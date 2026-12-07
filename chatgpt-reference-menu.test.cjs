const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { CONFIG, matchesSearch, fileKey, pointerFileHex, contentKey, scopeKey, scopeKeyRange, verifiedOwner, cleanReference, validThumbnail, fresh, catalogBody, detachedDownload, boundedImage,
  thumbnailMatchesReference, menuAvatarRequest, effectiveRequestHeaders, cleanRequestHeaders, referenceTransport, mergeReference, rowFiberInfo, isLibraryMenuItem, nativeSelection, DownloadQueue, IndexedPendingSet,
  ThumbnailInventory, SharedImages, PreviewLoader, ChatCacheSession, chatIdFor, deletedChatId, CHAT_CACHE_PREFIX, CHAT_CACHE_RECENT_KEY, CatalogSession, waitWithSignal, isReconnectedStorageError, PreviewCache, PersistentPreviewCache, HoverPreview, resizePreview, previewImageSize, previewPosition,
  ReferenceIndex, AccessWriteBatch, MenuRows, ReferenceClickGate, ReferenceFocusGate, REFERENCE_HOVER_EVENTS, nativeCatalog,
  referenceButton, referenceStatus, referenceNotice, referenceRefreshState, UI_MESSAGES, resolveUiLocale, uiLocale, translateUi, glyphPosition, renderUiStatus,
  mentionReferenceId, mentionHighlighted, highlightedMention, mentionImagePointers, referenceOwner, mentionIconBox, referencePill,
  RecentMisses } = require('./chatgpt-reference-menu.user.js');

// Existing pipeline regressions run with the lifecycle gate open. Lifecycle tests
// below use the unmodified gate and real fetch wrapper/history/storage integration.
// Source substitutions must fail loudly when the userscript text they target changes.
function replaceOnce(source, target, replacement) {
  assert.equal(source.split(target).length, 2, `test hook target not found exactly once: ${target.trim().slice(0, 60)}`);
  return source.replace(target, () => replacement);
}
function runtimeSource(managed = false) {
  const source = fs.readFileSync(require.resolve('./chatgpt-reference-menu.user.js'), 'utf8');
  return managed ? source : replaceOnce(source, 'return cacheSession.running && cacheSession.chatId === chatIdFor(location.href);', 'return true;');
}
function stateStorage(values = new Map()) {
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key),
    keys: () => [...values.keys()], get length() { return values.size; }, key: index => [...values.keys()][index] ?? null };
}
// Runs the real userscript in a fresh VM context. `expose` lines are injected right before
// the diagnostics block to reach closure internals; `window` adds window members (or builds
// them from the context); remaining options become extra or replacement context globals.
function loadRuntime({ fetch, href = 'https://chatgpt.com/', document = {}, managed = false, expose = [], window: extras = {},
  indexedDB = mockDatabase(), ...globals } = {}) {
  const window = { fetch };
  window.top = window;
  const context = { window, indexedDB, Request, Response, Headers, URL, AbortController, DOMException,
    location: { href, origin: 'https://chatgpt.com' },
    document: { hidden: true, body: null, head: null, addEventListener() {}, querySelectorAll: () => [], ...document },
    setTimeout, clearTimeout, queueMicrotask, BroadcastChannel: undefined, ...globals };
  Object.assign(window, typeof extras === 'function' ? extras(context) : extras);
  const source = expose.length ? replaceOnce(runtimeSource(managed), '  // Small diagnostics',
    `${expose.map(line => `  ${line}\n`).join('')}  // Small diagnostics`) : runtimeSource(managed);
  vm.runInNewContext(source, context);
  return { window, context };
}
// Minimal DOM element stub for menu rows, shared by the VM runtime contexts.
class Element {
  closest() { return this; }
  getAttribute() { return null; }
  hasAttribute() { return false; }
  querySelector() { return null; }
  getBoundingClientRect() { return { top: 20, bottom: 50, height: 30 }; }
  isConnected = true;
}

const ref = name => ({ id: name, entity_name: name, entity_type: 'asset', asset_pointer: `sediment://file_${name}`, thumbnail_asset_pointer: null });

test('참조 아이콘의 호버 이벤트만 막고 클릭·키보드와 다른 UI는 유지한다', () => {
  const icon = {}, unrelated = {};
  const gate = new ReferenceClickGate(target => target === icon ? icon : null);
  for (const type of REFERENCE_HOVER_EVENTS) {
    let blocked = false;
    assert.equal(gate.handle({ type, target: icon, stopImmediatePropagation() { blocked = true; } }), true);
    assert.equal(blocked, true);
  }
  for (const [type, target] of [['click', icon], ['pointerdown', icon], ['keydown', icon], ['pointerover', unrelated]]) {
    assert.equal(gate.handle({ type, target, stopImmediatePropagation() { throw new Error('native action blocked'); } }), false);
  }
});

test('참조 버튼의 호버 콜백 자체를 중립화하고 클릭·키보드·원본 props는 보존한다', () => {
  let hovered = 0, clicked = 0, keyed = 0;
  const original = Object.freeze({ onPointerEnter: () => hovered++, onPointerMoveCapture: () => hovered++,
    onMouseEnter: () => hovered++, onClick: () => clicked++, onKeyDown: () => keyed++ });
  const button = { __reactProps$fixture: original };
  const gate = new ReferenceClickGate(() => button);
  gate.prepare(button);
  const patched = button.__reactProps$fixture;
  patched.onPointerEnter(); patched.onPointerMoveCapture(); patched.onMouseEnter();
  patched.onClick(); patched.onKeyDown();
  assert.equal(hovered, 0);
  assert.equal(clicked, 1); assert.equal(keyed, 1);
  assert.equal(patched.onClick, original.onClick);
  assert.notEqual(patched.onPointerEnter, original.onPointerEnter);
  original.onPointerEnter(); assert.equal(hovered, 1, 'the original props object was not mutated');
  button.__reactProps$fixture = { ...original, onClick: () => clicked += 2 };
  gate.prepare(button); button.__reactProps$fixture.onPointerEnter(); button.__reactProps$fixture.onClick();
  assert.equal(hovered, 1); assert.equal(clicked, 3, 'new props after a render must be handled again');
});

test('참조 버튼 찾기는 SVG·텍스트 대상과 번역된 라벨을 지원하고 추가 버튼은 제외한다', () => {
  for (const label of ['사용된 참고 자료 1개 보기', '사용한 참고 이미지 2개 보기', 'View 2 references', 'Show the 1 reference used']) {
    const button = { getAttribute: () => label };
    const svg = { closest: () => button };
    assert.equal(referenceButton(svg), button);
    assert.equal(referenceButton({ nodeType: 3, parentElement: svg }), button);
  }
  assert.equal(referenceButton({ closest: () => ({ getAttribute: () => '참고 이미지 추가' }) }), null);
});

test('진행 상태는 필요한 숫자만 짧게 표시한다', () => {
  const progress = { total: 3001, discovered: 3001, ready: 2500, pending: 501, failed: 0 };
  assert.equal(referenceStatus({ progress }).text, '☷ 3,001 · 💾 2,500/0/3,001 · ◷ 501');
  const ready = { ...progress, ready: 3001, pending: 0 };
  assert.equal(referenceStatus({ progress: ready }).text, '☷ 3,001 · 💾 3,001');
  assert.equal(referenceStatus({ progress: ready, matched: 1, query: 'R001', refreshing: true }).text,
    '🔍 1 · ☷ 3,001 · 💾 3,001 · ↻…');
});

test('미확정·실패 상태는 짧은 표시와 상세 도움말로 구분한다', () => {
  const progress = { total: null, discovered: 150, ready: 73, pending: 76, failed: 1 };
  const result = referenceStatus({ progress, locale: 'ko', pages: 3, catalogError: true,
    storageError: { operation: 'thumbnails:readwrite', reason: 'timeout' }, storageWriteFailed: true });
  assert.equal(result.text, '☷ 150 / ? · 💾 73/1/? · ◷ 76 · ☷! · 💾!');
  assert.match(result.detail, /3페이지/); assert.match(result.detail, /timeout/);
  assert.equal(referenceStatus({ progress }).text, '☷ 150 / ? · 💾 73/1/? · ◷ 76 · ↻…');
});

test('진행 중인 조회·갱신·캐싱을 짧게 표시하고 종료·저장 중단 뒤에는 캐싱 표시를 지운다', () => {
  const progress = { total: 120, discovered: 120, ready: 100, pending: 20, failed: 0 };
  const prefix = '☷ 120 · 💾 100/0/120 · ◷ 20';
  assert.equal(referenceStatus({ progress, caching: true }).text, prefix + ' · ⇩…');
  assert.equal(referenceStatus({ progress, refreshing: true, caching: true }).text, prefix + ' · ↻… · ⇩…');
  assert.equal(referenceStatus({ progress: { ...progress, total: null }, caching: true }).text,
    '☷ 120 / ? · 💾 100/0/? · ◷ 20 · ↻… · ⇩…');
  assert.equal(referenceStatus({ progress, catalogError: true, caching: true }).text, prefix + ' · ☷! · ⇩…');
  assert.equal(referenceStatus({ progress, caching: true, storageWriteFailed: true }).text, prefix + ' · 💾!');
  assert.equal(referenceStatus({ progress }).text, prefix, 'pending items alone do not mean work is running');
  assert.equal(referenceStatus({ progress: { ...progress, ready: 120, pending: 0 } }).text, '☷ 120 · 💾 120');
});

test('캐시 재확인 작업은 상태줄에 표시하고 종료 뒤에는 제거한다', () => {
  const progress = { total: 120, discovered: 120, ready: 120, pending: 0, failed: 0 };
  const storageError = { operation: 'catalogs:readonly', reason: 'timeout' };
  assert.equal(referenceStatus({ progress, storageError, checkingCache: true }).text,
    '☷ 120 · 💾 120 · 🛡… · 💾!');
  assert.equal(referenceStatus({ progress }).text, '☷ 120 · 💾 120');
});

test('아이콘 UI는 화면 문구 없이 오류·진행·미확정 수를 구분하고 도움말 의미를 보존한다', () => {
  const model = referenceStatus({ progress: { total: null, discovered: 150, ready: 100, pending: 49, failed: 1 },
    caching: true, locale: 'ko', storageError: { operation: 'catalogs:readonly', reason: 'timeout' } });
  assert.doesNotMatch(model.text, /[가-힣A-Za-z]/);
  assert.equal(model.tokens.find(token => token.icon === 'list').value, '150 / ?');
  assert.equal(model.tokens.find(token => token.icon === 'refresh').busy, true);
  assert.equal(model.tokens.find(token => token.icon === 'download').busy, true);
  assert.equal(model.tokens.filter(token => token.icon === 'database' && token.error).length, 1);
  assert.match(model.detail, /캐싱 중/);
  assert.match(model.detail, /catalogs:readonly: timeout/);
  const loading = referenceNotice('verify', '선택한 참조 확인 중', true);
  const failure = referenceNotice('verify', '참조 확인 시간이 초과됐어', false, true);
  assert.equal(loading.text, '🛡…');
  assert.equal(failure.text, '🛡!');
  assert.equal(referenceNotice('error', 'Preview failed').text, '⚠');
  assert.equal(referenceNotice('image', 'Preview').text, '🖼');
  assert.equal(failure.tokens[0].busy, false);
  assert.match(failure.detail, /시간이 초과/);
});

test('새로고침 버튼은 갱신 중에도 누를 수 있고 선택 처리·연결 대기 때만 비활성화한다', () => {
  const session = { complete: false, failed: false, controller: new AbortController() };
  assert.equal(referenceRefreshState(session).busy, true);
  assert.equal(referenceRefreshState(session).disabled, false);
  assert.match(referenceRefreshState(session, true, false, 'ko').title, /취소하고 처음부터/);
  for (const changed of [{ complete: true }, { failed: true }, { controller: { signal: { aborted: true } } }]) {
    const result = referenceRefreshState({ ...session, ...changed });
    assert.equal(result.busy, false); assert.equal(result.disabled, false);
  }
  assert.equal(referenceRefreshState(null, false).disabled, true);
  assert.equal(referenceRefreshState(null, true, true).disabled, true);
});

test('증분 인덱스는 이름 중복·파일 공유·이름 및 포인터 변경·삭제를 반영한다', () => {
  const index = new ReferenceIndex();
  const one = ref('one'), alias = { ...ref('two'), entity_name: 'one', asset_pointer: one.asset_pointer };
  index.apply([one]);
  const version = index.version;
  assert.equal(index.apply([{ ...one }]).changed, 0);
  assert.equal(index.version, version);
  index.apply([alias]);
  assert.equal(index.byName.get('one').length, 2);
  assert.equal(index.byFile.get('file_one').length, 2);
  const changed = { ...alias, entity_name: 'renamed', asset_pointer: 'sediment://file_new' };
  const result = index.apply([changed]);
  assert.deepEqual([...result.names], ['one', 'renamed']);
  assert.equal(index.byName.get('one')[0], one);
  assert.equal(index.byFile.get('file_new')[0], changed);
  index.apply([changed], true);
  assert.equal(index.byId.size, 1);
  assert.equal(index.byName.has('one'), false);
  assert.equal(index.byFile.has('file_one'), false);
});

test('새 페이지 등록은 기존 전체 목록을 순회하거나 기존 항목을 재생성하지 않는다', () => {
  const index = new ReferenceIndex();
  const original = Array.from({ length: 2800 }, (_, i) => ref(String(i)));
  index.apply(original);
  index.byId.values = () => { throw new Error('full index scan'); };
  const extra = ref('last');
  index.apply([extra]);
  assert.equal(index.byId.size, 2801);
  assert.equal(index.byId.get('0'), original[0]);
  assert.equal(index.byId.get('last'), extra);
});

test('상태 변경과 요약은 전체 참조 대신 해당 파일만 갱신한다', () => {
  const inventory = new ThumbnailInventory();
  inventory.register(Array.from({ length: 3001 }, (_, i) => ref(String(i))));
  inventory.items.values = () => { throw new Error('full inventory scan'); };
  for (let i = 0; i < 3001; i++) inventory.mark('file_' + i, 'ready');
  assert.equal(inventory.summary().ready, 3001);
  inventory.mark('file_0', 'failed'); inventory.mark('file_0', 'failed');
  assert.equal(inventory.summary().ready, 3000);
  assert.equal(inventory.summary().failed, 1);
});

test('공유 파일의 일부 참조 변경·삭제 뒤에도 상태 집계가 일치한다', () => {
  const inventory = new ThumbnailInventory();
  const one = ref('one'), alias = { ...one, id: 'alias' };
  inventory.register([one, alias]); inventory.mark('file_one', 'ready');
  inventory.register([{ ...alias, asset_pointer: 'sediment://file_new' }]);
  assert.deepEqual(inventory.summary(), { total: null, discovered: 2, ready: 1, pending: 1, failed: 0, complete: false });
  inventory.finish([{ ...alias, asset_pointer: 'sediment://file_new' }]);
  inventory.mark('file_one', 'failed');
  assert.deepEqual(inventory.summary(), { total: 1, discovered: 1, ready: 0, pending: 1, failed: 0, complete: false });
  inventory.mark('file_new', 'ready');
  assert.equal(inventory.summary().complete, true);
  inventory.reset(); assert.equal(inventory.summary().discovered, 0);
});

function menuRowsFixture(count = 3) {
  let measurements = 0, writes = 0, labelsRead = 0;
  const index = new ReferenceIndex();
  const refs = Array.from({ length: count }, (_, i) => ref('R' + String(i).padStart(4, '0')));
  index.apply(refs);
  const rows = refs.map((reference, i) => ({
    textContent: reference.entity_name, label: reference.entity_name, classList: { add() {} },
    getAttribute: () => null, _hidden: false,
    get hidden() { return this._hidden; }, set hidden(value) { writes++; this._hidden = value; },
    getBoundingClientRect() { measurements++; return { top: i * 30 - 87000, bottom: i * 30 + 30 - 87000, height: 30 }; },
  }));
  const view = new MenuRows(index, row => { labelsRead++; return [row.label]; });
  const state = { menu: { getBoundingClientRect: () => ({ top: 0, bottom: 300 }) } };
  view.init(state); view.sync(state, rows); view.filter(state, '');
  return { index, view, state, rows, refs, measurements: () => measurements, writes: () => writes, labelsRead: () => labelsRead };
}

test('보이는 행 탐색은 목록 아래에서도 모든 행의 레이아웃을 읽지 않는다', () => {
  const h = menuRowsFixture(3000);
  const shown = h.view.visible(h.state, 1000);
  assert.equal(shown.length, 10);
  assert.equal(shown[0], h.rows[2900]);
  assert.ok(h.measurements() < 30, 'layout reads should scale with log(rows) + visible rows');
});

test('검색은 정규화된 이름을 재사용하고 바뀐 행만 숨긴다', () => {
  const h = menuRowsFixture();
  assert.equal(h.labelsRead(), 3);
  h.view.filter(h.state, 'ｒ０００１');
  assert.deepEqual(h.state.filteredRows, [h.rows[1]]);
  assert.equal(h.writes(), 2);
  h.view.filter(h.state, 'r0001');
  assert.equal(h.writes(), 2, 'unchanged visibility must not be written again');
  assert.equal(h.labelsRead(), 3);
});

test('부분 인덱스 갱신·같은 DOM 행의 이름 변경과 제거를 반영한다', () => {
  const h = menuRowsFixture();
  const renamed = { ...h.refs[1], entity_name: '새 이름', asset_pointer: 'sediment://file_changed' };
  h.rows[1].label = h.rows[1].textContent = '새 이름';
  h.state.dirtyNames = h.index.apply([renamed]).names;
  assert.equal(h.view.sync(h.state, h.rows), true);
  assert.equal(h.labelsRead(), 4, 'only the affected row should be reread');
  assert.equal(h.state.references.get(h.rows[1]), renamed);
  assert.equal(h.state.rowsByFile.has('file_R0001'), false);
  h.view.filter(h.state, '새 이름');
  assert.deepEqual(h.state.filteredRows, [h.rows[1]]);
  h.view.sync(h.state, [h.rows[0], h.rows[2]]);
  assert.equal(h.state.rowsByLabel.has('새 이름'), false);
  assert.equal(h.state.rowsByFile.has('file_changed'), false);
});

test('같은 파일을 사용하는 여러 행의 연결을 함께 보관한다', () => {
  const h = menuRowsFixture();
  h.state.dirtyNames = h.index.apply([{ ...h.refs[1], asset_pointer: h.refs[0].asset_pointer }]).names;
  h.view.sync(h.state, h.rows);
  assert.equal(h.state.rowsByFile.get('file_R0000').size, 2);
});

test('접근 시각은 같은 키를 합치고 최근에 저장한 키는 다시 쓰지 않는다', async () => {
  const written = [];
  const batch = new AccessWriteBatch(async items => written.push(new Map(items)), { delay: 10000, size: 128, interval: 60 });
  batch.touch('one', 100); batch.touch('one', 110); batch.touch('two', 120);
  assert.equal(written.length, 0);
  await batch.flush();
  assert.deepEqual([...written[0]], [['one', 110], ['two', 120]]);
  batch.touch('one', 130); await batch.flush();
  assert.equal(written.length, 1);
  batch.touch('one', 180); await batch.flush(); assert.equal(written.length, 2);
  batch.clear();
});

test('접근 시각 저장 중 새 접근·계정 전환·저장 오류도 다음 묶음을 막지 않는다', async () => {
  let release;
  const written = [];
  const batch = new AccessWriteBatch(async items => {
    written.push(new Map(items));
    if (written.length === 1) await new Promise(resolve => { release = resolve; });
    if (written.length === 2) throw new Error('storage failed');
  }, { delay: 10000, size: 128, interval: 0 });
  batch.touch('old', 100); const first = batch.flush();
  await until(() => release, 'flush did not start');
  batch.clear(); batch.touch('new', 200); release(); await first;
  assert.equal(batch.written.has('old'), false);
  await batch.flush();
  assert.equal(batch.written.has('new'), false, 'failed metadata writes must not count as persisted');
  batch.touch('new', 300); await batch.flush();
  assert.equal(batch.written.get('new'), 300);
  batch.clear();
});

function previewHarness({ load, current = () => true, delay = 0 } = {}) {
  const revoked = [];
  let counter = 0;
  const cache = new PreviewCache({ urls: { createObjectURL: () => 'blob:preview-' + ++counter, revokeObjectURL: url => revoked.push(url) } });
  const shown = [];
  let hides = 0;
  const preview = new HoverPreview({ cache, load, current, delay, show: state => shown.push(state), hide: () => hides++ });
  return { preview, shown, revoked, hides: () => hides };
}

test('큰 미리보기는 머무른 항목만 요청하고 떠나면 요청을 취소한다', async () => {
  let calls = 0, signal;
  const h = previewHarness({ delay: 20, load: async (_, s) => { calls++; signal = s; return new Promise(() => {}); } });
  h.preview.open('skipped', ref('skipped'), { row: {} });
  h.preview.close();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls, 0);
  h.preview.open('one', ref('one'), { row: {} });
  await until(() => calls === 1, 'hover request not started');
  h.preview.close();
  assert.equal(signal.aborted, true);
  assert.equal(h.preview.target, null);
});

test('늦은 이전 미리보기 응답은 새 항목을 덮어쓰거나 캐시에 저장하지 않는다', async () => {
  const releases = new Map();
  const h = previewHarness({ load: reference => new Promise(resolve => releases.set(reference.id, resolve)) });
  h.preview.open('old', ref('old'), { row: {} });
  await until(() => releases.has('old'), 'old not started');
  h.preview.open('new', ref('new'), { row: {} });
  await until(() => releases.has('new'), 'new not started');
  releases.get('new')(new Blob(['new'], { type: 'image/png' }));
  await until(() => h.shown.some(s => s.key === 'new' && s.status === 'ready'), 'new not shown');
  releases.get('old')(new Blob(['old'], { type: 'image/png' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.preview.cache.entries.size, 1);
  assert.equal(h.preview.cache.get('old'), null);
  assert.equal(h.shown.at(-1).key, 'new');
  h.preview.close(); h.preview.cache.clear();
});

test('큰 미리보기는 같은 계정·파일 연결의 최근 이미지를 재사용한다', async () => {
  let calls = 0;
  const h = previewHarness({ load: async () => { calls++; return new Blob(['image'], { type: 'image/png' }); } });
  const row = {};
  h.preview.open('account-a/file-one', ref('one'), { row });
  await until(() => h.shown.some(s => s.status === 'ready'), 'preview not shown');
  const first = h.shown.at(-1).url;
  h.preview.close();
  h.preview.open('account-a/file-one', ref('one'), { row });
  await until(() => h.shown.filter(s => s.status === 'ready').length === 2, 'cached preview not shown');
  assert.equal(calls, 1);
  assert.equal(h.shown.at(-1).url, first);
  h.preview.open('account-b/file-one', ref('one'), { row });
  await until(() => calls === 2, 'other account reused preview');
  h.preview.close(); h.preview.cache.clear();
});

test('메뉴 종료나 계정 변경 뒤 도착한 큰 이미지는 표시하지 않는다', async () => {
  let valid = true, release;
  const h = previewHarness({ current: () => valid, load: () => new Promise(resolve => { release = resolve; }) });
  h.preview.open('one', ref('one'), { row: {} });
  await until(() => release, 'preview not requested');
  valid = false;
  release(new Blob(['image'], { type: 'image/png' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.shown.some(s => s.status === 'ready'), false);
  assert.equal(h.preview.cache.entries.size, 0);
  h.preview.close();
});

test('큰 미리보기 로딩 실패는 오류로 표시하고 재진입 때 다시 시도한다', async () => {
  let calls = 0;
  const h = previewHarness({ load: async () => { calls++; throw new Error('failed'); } });
  const row = {};
  h.preview.open('one', ref('one'), { row });
  await until(() => h.shown.at(-1)?.status === 'error', 'error not shown');
  h.preview.close(); h.preview.open('one', ref('one'), { row });
  await until(() => calls === 2, 'retry not started');
  h.preview.close();
});

function diskPreviewHarness({ database, commit, ...options } = {}) {
  database ||= mockDatabase({ commit });
  const h = cacheWorkerHarness({ pages: new Map(), database });
  let scope = 'scope-a', nextUrl = 0;
  const revoked = [];
  const cacheOptions = { scope: () => scope, resize: async blob => ({ blob, width: 1, height: 1 }), urls: {
    createObjectURL: () => 'blob:disk-test-' + ++nextUrl, revokeObjectURL: url => revoked.push(url),
  }, ...options, diskLimit: options.diskLimit ?? options.limit ?? CONFIG.hoverDiskEntries,
    diskMaxBytes: options.diskMaxBytes ?? options.maxBytes ?? CONFIG.hoverDiskBytes };
  const cache = new PersistentPreviewCache(h.cache.storage, cacheOptions);
  const key = (name, owner = 'scope-a') => JSON.stringify([owner, name, 'sediment://file_' + name, null]);
  return { ...h, cache, database, cacheOptions, key, revoked, setScope(value) { scope = value; cache.clear(); } };
}

test('원본 이미지 요청은 공유하고 한 소비자 취소가 다른 소비자를 끊지 않는다', async () => {
  const shared = new SharedImages();
  let release, rootSignal, calls = 0;
  const load = signal => { calls++; rootSignal = signal; return new Promise(resolve => { release = () => resolve(new Response('original', {headers:{'content-type':'image/png'}})); }); };
  const controller = new AbortController();
  const cancelled = assert.rejects(shared.get('file', load, controller.signal), {name:'AbortError'});
  const retained = shared.get('file', load);
  await until(() => release, 'shared source not started');
  controller.abort(); await cancelled;
  assert.equal(rootSignal.aborted, false);
  release(); assert.equal(await (await retained).text(), 'original');
  assert.equal(await (await shared.get('file', load)).text(), 'original');
  assert.equal(calls, 1); shared.clear(); assert.equal(shared.bytes, 0);
});

test('일시적 원본 공유는 개수·용량·짧은 만료를 지키며 실패 응답은 재사용하지 않는다', async () => {
  const shared = new SharedImages({limit:1,maxBytes:4,lifetime:10});
  const load = async () => new Response('abc', {headers:{'content-type':'image/png'}});
  await shared.get('one',load); await shared.get('two',load);
  assert.equal(shared.entries.has('one'),false); assert.equal(shared.bytes,3);
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(shared.entries.size,0); assert.equal(shared.bytes,0);
  let failures=0;
  const fail=async()=>{failures++;return new Response('error',{status:500});};
  await shared.get('bad',fail); await shared.get('bad',fail);
  assert.equal(failures,2); shared.clear();
});

function previewLoaderHarness({load, queue = new DownloadQueue(2,1), ...options}={}) {
  const h=diskPreviewHarness(options);
  const loader=new PreviewLoader({cache:h.cache,queue,load,scope:h.cacheOptions.scope});
  const transport={scope:'scope-a'};
  const register=items=>{for(const item of items)loader.register('scope-a',item,transport);};
  return {...h,loader,transport,register};
}

test('큰 미리보기는 보이는 항목을 우선하고 팝업 대기가 취소돼도 모든 백그라운드 작업을 마친다',async()=>{
  const holds=new Map(), order=[];
  const h=previewLoaderHarness({load:(reference,transport,signal)=>new Promise(resolve=>{
    order.push(reference.id);holds.set(reference.id,{signal,release:()=>resolve(new Response('image',{headers:{'content-type':'image/png'}}))});
  })});
  const items=['one','two','visible'].map(ref);
  h.loader.setVisible(['visible']); h.register(items); h.loader.finish('scope-a',items);
  try {
    await until(()=>holds.has('visible'),'visible preview did not start');
    assert.deepEqual(order,['one','visible']);
    holds.get('visible').release();
    await until(()=>h.loader.inventory.summary().ready===1,'visible preview did not commit');
    assert.equal(h.loader.inventory.items.get('one').status,'pending');
    const controller=new AbortController();
    const cancelled=assert.rejects(h.loader.request(items[1],h.transport,controller.signal),{name:'AbortError'});
    await until(()=>holds.has('two'),'requested preview did not get priority');
    controller.abort();await cancelled;
    assert.equal(holds.get('two').signal.aborted,false);
    h.loader.setVisible([]);holds.get('one').release();holds.get('two').release();
    await until(()=>h.loader.inventory.summary().complete,'hidden previews did not finish');
    assert.equal(h.database.stores.get('previews').size,3);
    assert.equal(h.cache.entries.size,0,'prefetch must not fill the object-URL memory cache');
    assert.equal(order.filter(id=>id==='two').length,1,'popup and prefetch share one job');
  } finally {h.loader.reset();h.cache.clear();for(const job of holds.values())job.release();}
});

test('큰 미리보기는 페이지 수신 즉시 시작하고 디스크 커밋 전에는 완료로 세지 않는다',async()=>{
  let releaseCommit,loads=0;
  const h=previewLoaderHarness({load:async()=>{loads++;return new Response('image',{headers:{'content-type':'image/png'}});},
    commit:async(store,mode)=>{if(store==='previews'&&mode==='readwrite'&&!releaseCommit)await new Promise(resolve=>{releaseCommit=resolve;});}});
  const item=ref('one');h.register([item]);
  await until(()=>releaseCommit,'first page preview did not reach storage');
  assert.equal(loads,1);assert.equal(h.loader.inventory.summary().total,null);
  assert.equal(h.loader.inventory.summary().ready,0);
  h.loader.finish('scope-a',[item]);releaseCommit();
  await until(()=>h.loader.inventory.summary().complete,'preview did not commit');
  h.loader.reset();h.cache.clear();
});

test('전체 목록의 큰 미리보기는 기존 디스크 한도를 넘어도 보호하고 삭제된 참조는 보호에서 뺀다',async()=>{
  const h=previewLoaderHarness({diskLimit:1,diskMaxBytes:3,load:async()=>new Response('abc',{headers:{'content-type':'image/png'}})});
  const items=['one','two','three'].map(ref);h.register(items);h.loader.finish('scope-a',items);
  await until(()=>h.loader.inventory.summary().complete,'protected previews did not finish');
  assert.equal(h.database.stores.get('previews').size,3,'keep the whole current catalog');
  h.loader.finish('scope-a',items.slice(0,2));await h.cache.prune();
  assert.equal(h.database.stores.get('previews').size,2);
  assert.equal(h.loader.inventory.summary().total,2);
  h.loader.reset();h.cache.clear();
});

test('큰 미리보기 저장소 실패는 추가 전송을 중단하고 시도하지 않은 항목은 대기로 유지한다',async()=>{
  let loads=0;
  const h=previewLoaderHarness({load:async()=>{loads++;return new Response('image',{headers:{'content-type':'image/png'}});},
    commit:(store,mode)=>{if(store==='previews'&&mode==='readwrite')throw new DOMException('Quota','QuotaExceededError');}});
  const items=['one','two','three','four'].map(ref);h.register(items);h.loader.finish('scope-a',items);
  await until(()=>h.loader.paused&&h.loader.tasks.size===0,'storage failure did not stop work');
  const progress=h.loader.inventory.summary();
  assert.equal(progress.ready,0);assert.equal(progress.failed,1);assert.equal(progress.pending,3);
  const before=loads;h.register([ref('five')]);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(loads,before);assert.equal(h.loader.inventory.summary().failed,1);assert.equal(h.loader.inventory.summary().pending,4);
  h.loader.reset();h.cache.clear();
});

test('큰 미리보기 작업은 계정 전환 시 취소되고 이전 응답을 저장하지 않는다',async()=>{
  let release,signal;
  const h=previewLoaderHarness({load:(reference,transport,s)=>{signal=s;return new Promise(resolve=>{release=()=>resolve(new Response('old',{headers:{'content-type':'image/png'}}));});}});
  h.register([ref('one')]);await until(()=>release,'preview did not start');
  h.setScope('scope-b');h.loader.reset();assert.equal(signal.aborted,true);release();
  await new Promise(resolve=>setImmediate(resolve));await h.cache.pending;
  assert.equal(h.database.stores.get('previews').size,0);
  assert.equal(h.loader.inventory.summary().discovered,0);h.cache.clear();
});

test('큰 미리보기 진행 아이콘은 성공/실패/전체 묶음과 일시중단을 표시한다',()=>{
  const progress={total:5,discovered:5,ready:5,pending:0,failed:0};
  const model=referenceStatus({progress,locale:'ko',previewProgress:{total:5,discovered:5,ready:3,pending:1,failed:1},previewCaching:true});
  const image=model.tokens.find(token=>token.icon==='image');
  assert.equal(image.value,'3/1/5');assert.equal(image.busy,true);assert.match(model.detail,/큰 미리보기 확인 5 · 큰 미리보기 대기 1/);
  const paused=referenceStatus({progress,previewProgress:{total:5,discovered:5,ready:3,pending:0,failed:2},previewCaching:true,previewPaused:true});
  assert.equal(paused.tokens.find(token=>token.icon==='image').error,true);
  assert.equal(paused.tokens.find(token=>token.icon==='image').busy,false);
});

test('큰 미리보기 축소는 전체 원본을 medium으로 처리하고 저장용 Blob을 두 상한 안에 만든다', async () => {
  for (const [sourceWidth, sourceHeight, width, height] of [[600,800,255,340], [1200,600,480,240], [200,2400,28,340], [2400,100,480,20]]) {
    let closed = false, drawn, encoded;
    const bitmap = { width: sourceWidth, height: sourceHeight, close() { closed = true; } };
    const context = { drawImage(...args) { drawn = args; } };
    const output = new Blob(['scaled'], { type: 'image/webp' });
    const canvas = { getContext: () => context, toBlob(callback, type, quality) { encoded = { type, quality }; callback(output); } };
    const result = await resizePreview(new Blob(['original'], { type: 'image/png' }), {
      decode: async () => bitmap, createCanvas: () => canvas,
    });
    assert.equal(canvas.width, width); assert.equal(canvas.height, height);
    assert.deepEqual(drawn, [bitmap, 0, 0, width, height], 'draw the whole image without a crop rectangle');
    assert.equal(context.imageSmoothingEnabled, true); assert.equal(context.imageSmoothingQuality, 'medium');
    assert.deepEqual(encoded, { type: 'image/webp', quality: 0.8 });
    assert.equal(result.blob, output); assert.equal(result.width, width); assert.equal(result.height, height);
    assert.equal(closed, true);
  }
  let closed = false;
  const small = new Blob(['small'], { type: 'image/png' });
  const kept = await resizePreview(small, { decode: async () => ({ width: 100, height: 80, close() { closed = true; } }),
    createCanvas() { throw new Error('small originals must not be upscaled or re-encoded'); } });
  assert.equal(kept.blob, small); assert.equal(kept.width, 100); assert.equal(kept.height, 80); assert.equal(closed, true);
});

test('큰 미리보기 인코딩 실패 때 디코딩한 비트맵을 해제한다', async () => {
  let closed = false;
  await assert.rejects(resizePreview(new Blob(['image']), {
    decode: async () => ({ width: 600, height: 800, close() { closed = true; } }),
    createCanvas: () => ({ getContext: () => ({ drawImage() {} }), toBlob: callback => callback(null) }),
  }), /encoding failed/);
  assert.equal(closed, true);
});

test('기존 원본 캐시는 한 번 변환해 교체하고 저장 시각·30일 만료를 연장하지 않는다', async () => {
  let resized = 0;
  const h = diskPreviewHarness({ resize: async () => { resized++; return { blob: new Blob(['scaled'], { type: 'image/webp' }), width: 255, height: 340 }; } });
  const key = h.key('legacy'), savedAt = Date.now() - 10000;
  await h.cache.storage.put('previews', { key, scope: 'scope-a', savedAt, accessedAt: savedAt,
    blob: new Blob(['original-large'], { type: 'image/png' }) });
  assert.ok(await h.cache.get(key)); await h.cache.pending;
  const record = h.database.stores.get('previews').get(key);
  assert.equal(await record.blob.text(), 'scaled');
  assert.equal(record.savedAt, savedAt); assert.equal(record.width, 255); assert.equal(record.height, 340);
  assert.match(record.processing, /480x340-medium/);
  h.cache.clear(); assert.ok(await h.cache.get(key));
  assert.equal(resized, 1, 'do not repeatedly resize and recompress a processed cache hit');
  h.cache.clear();
});

test('축소 처리 중 커서 이탈이나 계정 변경이 생기면 새 이미지를 캐시에 저장하지 않는다', async () => {
  for (const change of ['cancel', 'account']) {
    let release;
    const h = diskPreviewHarness({ resize: blob => new Promise(resolve => { release = () => resolve({ blob, width: 1, height: 1 }); }) });
    const controller = new AbortController();
    const rejected = assert.rejects(h.cache.put(h.key('one'), new Blob(['image'], { type: 'image/png' }), undefined, controller.signal), { name: 'AbortError' });
    await until(() => release, 'resize not started');
    if (change === 'cancel') controller.abort(); else h.setScope('scope-b');
    release(); await rejected; await h.cache.pending;
    assert.equal(h.cache.entries.size, 0); assert.equal(h.database.stores.get('previews').size, 0);
    h.cache.clear();
  }
});

test('기존 미리보기 디코딩 실패는 손상 레코드를 제거해 다음 수신 경로로 넘긴다', async () => {
  const h = diskPreviewHarness({ resize: async () => { throw new Error('decode failed'); } });
  const key = h.key('broken'), savedAt = Date.now();
  await h.cache.storage.put('previews', { key, scope: 'scope-a', savedAt, accessedAt: savedAt,
    blob: new Blob(['broken'], { type: 'image/png' }) });
  assert.equal(await h.cache.get(key), null); await h.cache.pending;
  assert.equal(h.database.stores.get('previews').has(key), false);
  assert.equal(h.cache.entries.size, 0); h.cache.clear();
});

test('늦게 끝난 이전 축소가 더 최신 이미지의 캐시를 덮어쓰지 않는다', async () => {
  let release;
  const h = diskPreviewHarness({ resize: async blob => {
    if (await blob.text() === 'old') await new Promise(resolve => { release = resolve; });
    return { blob, width: 1, height: 1 };
  } });
  const key = h.key('one');
  const old = assert.rejects(h.cache.put(key, new Blob(['old'], { type: 'image/png' })), { name: 'AbortError' });
  await until(() => release, 'old resize not started');
  await h.cache.put(key, new Blob(['new'], { type: 'image/png' }));
  release(); await old; await h.cache.pending;
  assert.equal(await h.database.stores.get('previews').get(key).blob.text(), 'new');
  h.cache.clear();
});

test('큰 미리보기 Blob은 새 탭의 저장소 연결에서도 복원하며 표시 URL 자체는 저장하지 않는다', async () => {
  const h = diskPreviewHarness();
  const key = h.key('one'), blob = new Blob(['original-image'], { type: 'image/png' });
  const first = await h.cache.put(key, blob);
  await h.cache.pending;
  const record = h.database.stores.get('previews').get(key);
  assert.equal(await record.blob.text(), 'original-image');
  assert.equal('url' in record, false);
  assert.equal(record.scope, 'scope-a');
  h.cache.clear();
  const tab = cacheWorkerHarness({ pages: new Map(), database: h.database });
  const restored = new PersistentPreviewCache(tab.cache.storage, h.cacheOptions);
  assert.equal(restored.entries.size, 0);
  const url = await restored.get(key);
  assert.notEqual(url, first, 'object URLs belong to each document');
  assert.equal(restored.entries.size, 1);
  assert.equal(await restored.get(h.key('other-pointer')), null);
  assert.equal(await restored.get(h.key('one', 'scope-b')), null);
  restored.clear();
});

test('큰 미리보기 DB 업그레이드는 기존 목록·썸네일 레코드를 보존한다', async () => {
  const database = mockDatabase();
  await new Promise(resolve => {
    const request = database.open('chatgpt-reference-menu-fast-v1', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('catalogs'); request.result.createObjectStore('thumbnails');
    };
    request.onsuccess = resolve;
  });
  database.stores.get('catalogs').set('legacy', { key: 'legacy', data: 'catalog' });
  database.stores.get('thumbnails').set('legacy', { key: 'legacy', data: 'thumbnail' });
  const h = diskPreviewHarness({ database });
  assert.equal((await h.cache.storage.get('catalogs', 'legacy')).data, 'catalog');
  assert.equal((await h.cache.storage.get('thumbnails', 'legacy')).data, 'thumbnail');
  assert.equal(database.stores.has('previews'), true);
});

test('디스크 미리보기 복원은 저장 시각을 유지하며 메모리를 지워도 디스크는 보존한다', async () => {
  let time = 100000;
  const h = diskPreviewHarness({ now: () => time, lifetime: 50 });
  const key = h.key('one');
  await h.cache.put(key, new Blob(['image'], { type: 'image/png' })); await h.cache.pending;
  h.cache.clear(); time += 30;
  assert.ok(await h.cache.get(key));
  assert.equal(h.cache.entries.get(key).savedAt, 100000, 'reading must not extend the expiry');
  time += 21;
  assert.equal(await h.cache.get(key), null);
  await h.cache.pending;
  assert.equal(h.database.stores.get('previews').has(key), false);
  h.cache.clear();
});

test('디스크 미리보기는 최근 사용·개수·합산 바이트·만료 한도를 지킨다', async () => {
  let time = 100000;
  const lifetime = CONFIG.accessWriteIntervalMs * 4;
  const h = diskPreviewHarness({ now: () => time, lifetime, limit: 2, maxBytes: 8 });
  const put = async name => { await h.cache.put(h.key(name), new Blob(['abc'], { type: 'image/webp' })); await h.cache.pending; };
  await put('one'); time++; await put('two');
  time += CONFIG.accessWriteIntervalMs + 1; await h.cache.get(h.key('one')); await h.cache.accessWrites.flush();
  time++; await put('three');
  const records = h.database.stores.get('previews');
  assert.equal(records.has(h.key('one')), true);
  assert.equal(records.has(h.key('two')), false, 'evict the less recently accessed record');
  assert.equal(records.size, 2);
  const smaller = new PersistentPreviewCache(h.cache.storage, { ...h.cacheOptions, maxBytes: 5, limit: 10, diskMaxBytes: 5, diskLimit: 10 });
  await smaller.prune();
  assert.equal([...records.values()].reduce((sum, record) => sum + record.blob.size, 0), 3);
  time += lifetime + 1; await smaller.prune();
  assert.equal(records.size, 0);
  await assert.rejects(smaller.put(h.key('large'), new Blob(['123456'], { type: 'image/png' })), /Invalid/);
  h.cache.clear(); smaller.clear();
});

test('계정을 바꾸는 동안 완료된 디스크 읽기는 이전 계정 이미지를 메모리에 되살리지 않는다', async () => {
  let release;
  const h = diskPreviewHarness({ commit: async (store, mode) => {
    if (store === 'previews' && mode === 'readonly') await new Promise(resolve => { release = resolve; });
  } });
  const key = h.key('one');
  await h.cache.put(key, new Blob(['image'], { type: 'image/png' })); await h.cache.pending; h.cache.clear();
  const reading = h.cache.get(key);
  await until(() => release, 'disk read not started');
  h.setScope('scope-b'); release();
  assert.equal(await reading, null);
  assert.equal(h.cache.entries.size, 0);
  assert.equal(await h.cache.get(key), null);
  assert.equal(h.database.stores.get('previews').has(key), true, 'other account cache remains isolated on disk');
});

test('같은 디스크 읽기는 공유하되 한 미리보기의 취소는 다른 대기를 취소하지 않는다', async () => {
  let release, reads = 0;
  const h = diskPreviewHarness({ commit: async (store, mode) => {
    if (store === 'previews' && mode === 'readonly') { reads++; await new Promise(resolve => { release = resolve; }); }
  } });
  const key = h.key('one');
  await h.cache.put(key, new Blob(['image'], { type: 'image/png' })); await h.cache.pending; h.cache.clear();
  const controller = new AbortController();
  const cancelled = assert.rejects(h.cache.get(key, controller.signal), { name: 'AbortError' });
  const retained = h.cache.get(key);
  await until(() => release, 'disk read not started');
  controller.abort(); await cancelled; release();
  assert.ok(await retained); assert.equal(reads, 1);
  h.cache.clear();
});

test('큰 미리보기 저장이 실패해도 이미 받은 이미지는 메모리에서 재사용한다', async () => {
  const h = diskPreviewHarness({ commit: (store, mode) => {
    if (store === 'previews' && mode === 'readwrite') throw new DOMException('Quota', 'QuotaExceededError');
  } });
  const key = h.key('one');
  const url = await h.cache.put(key, new Blob(['image'], { type: 'image/png' }));
  assert.equal(typeof url, 'string', 'display must not wait for disk persistence');
  await h.cache.pending;
  assert.equal(await h.cache.get(key), url);
  assert.equal(h.database.stores.get('previews').size, 0);
  assert.equal(h.status().cacheStorageError.operation, 'previews:readwrite');
  h.cache.clear();
});

test('표시에 실패한 큰 미리보기를 삭제하면 예약된 저장 뒤에도 디스크에 남지 않는다', async () => {
  let release;
  const h = diskPreviewHarness({ commit: async (store, mode) => {
    if (!release && store === 'previews' && mode === 'readwrite') await new Promise(resolve => { release = resolve; });
  } });
  const key = h.key('one');
  await h.cache.put(key, new Blob(['bad-image'], { type: 'image/png' }));
  await until(() => release, 'write not started');
  h.cache.delete(key);
  assert.equal(await h.cache.get(key), null, 'invalidated images must not be restored while deletion waits');
  release(); await h.cache.pending;
  assert.equal(h.database.stores.get('previews').has(key), false);
  h.cache.clear();
});

test('큰 미리보기 캐시는 개수·바이트·만료 한도를 지키고 객체 URL을 해제한다', () => {
  let time = 0, counter = 0;
  const revoked = [];
  const cache = new PreviewCache({ limit: 2, maxBytes: 8, lifetime: 50, now: () => time,
    urls: { createObjectURL: () => 'blob:' + ++counter, revokeObjectURL: url => revoked.push(url) } });
  const blob = new Blob(['abc']);
  cache.put('one', blob); cache.put('two', blob);
  cache.get('one'); cache.put('three', blob);
  assert.equal(cache.get('two'), null, 'evict least recently used');
  assert.deepEqual(revoked, ['blob:2']);
  cache.put('large', new Blob(['1234567']));
  assert.equal(cache.entries.size, 1, 'enforce byte budget');
  assert.equal(cache.bytes, 7);
  assert.throws(() => cache.put('too-large', new Blob(['123456789'])));
  time = 50;
  assert.equal(cache.get('large'), null);
  assert.equal(cache.bytes, 0);
  assert.equal(revoked.length, 4);
  cache.put('last', blob); cache.clear();
  assert.equal(cache.entries.size, 0);
  assert.equal(revoked.length, 5);
});

test('미리보기 이미지 영역은 세로·가로·극단 비율과 작은 화면에서 비율을 유지하며 두 상한 안에 들어간다', () => {
  const viewport = { width: 1200, height: 800 };
  assert.deepEqual(previewImageSize(600, 800, viewport), { width: 255, height: 340 });
  assert.deepEqual(previewImageSize(1200, 600, viewport), { width: 480, height: 240 });
  assert.deepEqual(previewImageSize(100, 80, viewport), { width: 100, height: 80 }, 'do not upscale small originals');
  for (const [width, height] of [[2400, 100], [100, 2400], [600, 800], [1200, 600]]) {
    for (const screen of [viewport, { width: 240, height: 260 }]) {
      const size = previewImageSize(width, height, screen);
      assert.ok(size.width <= 480 && size.width <= screen.width - 38 + 1e-9);
      assert.ok(size.height <= 340 && size.height <= screen.height - 110 + 1e-9);
      assert.ok(Math.abs(size.width / size.height - width / height) < 1e-9);
    }
  }
  assert.equal(previewImageSize(0, 100, viewport), null);
});

test('디스크 미리보기는 RAM 퇴출 뒤에도 더 많은 이미지를 보관하고 다시 복원한다', async () => {
  const h = diskPreviewHarness({ limit: 1, maxBytes: 4, diskLimit: 3, diskMaxBytes: 9 });
  for (const name of ['one', 'two', 'three']) {
    await h.cache.put(h.key(name), new Blob(['abc'], { type: 'image/png' })); await h.cache.pending;
  }
  assert.equal(h.cache.entries.size, 1);
  assert.equal(h.cache.bytes, 3);
  assert.equal(h.database.stores.get('previews').size, 3);
  assert.ok(await h.cache.get(h.key('one')));
  assert.equal(h.cache.entries.size, 1);
  assert.equal(h.cache.entries.has(h.key('one')), true);
  h.cache.clear();
});

test('큰 미리보기는 기존 5분보다 오래 보관하고 저장 후 썸네일과 같은 30일에 만료된다', async () => {
  let time = 100000;
  const h = diskPreviewHarness({ now: () => time });
  const key = h.key('one');
  await h.cache.put(key, new Blob(['image'], { type: 'image/png' })); await h.cache.pending;
  h.cache.clear(); time += 29 * 24 * 60 * 60 * 1000;
  assert.ok(await h.cache.get(key), '29-day-old disk data remains valid');
  await h.cache.accessWrites.flush();
  assert.equal(h.database.stores.get('previews').get(key).savedAt, 100000);
  time += 24 * 60 * 60 * 1000;
  assert.equal(await h.cache.get(key), null);
  await h.cache.pending;
  assert.equal(h.database.stores.get('previews').has(key), false);
  h.cache.clear();
});

test('큰 미리보기는 목록 좌우 여백을 골라 화면 아래·오른쪽을 벗어나지 않는다', () => {
  const panel = { width: 320, height: 450 }, viewport = { width: 1200, height: 800 };
  assert.deepEqual(previewPosition({ top: 600 }, { left: 10, right: 500 }, panel, viewport), { left: 510, top: 342 });
  assert.deepEqual(previewPosition({ top: -30 }, { left: 700, right: 1150 }, panel, viewport), { left: 370, top: 8 });
  assert.deepEqual(previewPosition({ top: 10 }, { left: 20, right: 340 }, { width: 344, height: 450 }, { width: 360, height: 500 }), { left: 8, top: 10 });
});

test('커서 팝업은 16px 떨어져 표시하고 화면 끝에서는 좌우·상하를 뒤집는다', () => {
  const row = { top: 50 }, menu = { left: 20, right: 500 };
  const panel = { width: 320, height: 450 }, viewport = { width: 1200, height: 800 };
  assert.deepEqual(previewPosition(row, menu, panel, viewport, { x: 400, y: 100 }), { left: 416, top: 116 });
  assert.deepEqual(previewPosition(row, menu, panel, viewport, { x: 1100, y: 700 }), { left: 764, top: 234 });
  assert.deepEqual(previewPosition(row, menu, panel, viewport, { x: 400, y: 700 }), { left: 416, top: 234 });
  assert.deepEqual(previewPosition(row, menu, panel, { width: 360, height: 500 }, { x: 150, y: 250 }), { left: 8, top: 8 });
});

test('검색은 유니코드를 정규화하고 모든 단어를 찾는다', () => {
  assert.equal(matchesSearch('R001__샘플-이미지__앞면', 'r001 샘플'), true);
  assert.equal(matchesSearch('R001__샘플-이미지__앞면', 'r080 샘플'), false);
  assert.equal(matchesSearch('R001__샘플-이미지__앞면', ''), true);
});

test('계정 또는 사용자를 확인하지 못하면 캐시 범위를 만들지 않는다', () => {
  assert.equal(scopeKey(null, 'workspace'), null);
  assert.equal(scopeKey('user', null), null);
  assert.notEqual(scopeKey('one', 'workspace'), scopeKey('two', 'workspace'));
  assert.notEqual(scopeKey('user', 'one'), scopeKey('user', 'two'));
});

test('서버 응답의 소유자가 혼합돼 있으면 캐시 사용자로 사용하지 않는다', () => {
  assert.equal(verifiedOwner([{ id: 'AccountUserId_one~refimage_x' }]), 'AccountUserId_one');
  assert.equal(verifiedOwner([{ id: 'AccountUserId_one~refimage_x' }, { id: 'AccountUserId_two~refimage_y' }]), null);
  assert.equal(verifiedOwner([{ id: 'unscoped' }]), null);
});

test('원격 URL을 저장하지 않고 안정적인 포인터를 보관한다', () => {
  const result = cleanReference({ ...ref('R001'), content_url: 'https://example.test/temporary?secret=x', thumbnail_url: 'https://example.test/temporary' });
  assert.equal(result.content_url, null);
  assert.equal(result.thumbnail_url, null);
  assert.equal(result.asset_pointer, 'sediment://file_R001');
  assert.equal(cleanReference({ id: 'broken', entity_name: 'broken' }), null);
});

test('콘텐츠 URL의 파일 ID만 인식한다', () => {
  assert.equal(contentKey(new URL('https://chatgpt.com/backend-api/estuary/content?id=file_abc&sig=private')), 'file_abc');
  assert.equal(contentKey(new URL('https://chatgpt.com/backend-api/estuary/content?unrelated=file_abc')), null);
});

test('만료 시각과 미래 시각 캐시는 신선한 데이터로 취급하지 않는다', () => {
  assert.equal(fresh({ savedAt: 50 }, 50, 99), true);
  assert.equal(fresh({ savedAt: 50 }, 50, 100), false);
  assert.equal(fresh({ savedAt: 101 }, 50, 100), false);
});

test('캐시 썸네일은 작은 이미지 데이터 URL만 허용한다', () => {
  assert.equal(validThumbnail({ dataUrl: 'data:image/webp;base64,YWJj' }), true);
  assert.equal(validThumbnail({ dataUrl: 'https://external.test/image.png' }), false);
  assert.equal(validThumbnail({ dataUrl: 'data:text/html;base64,YWJj' }), false);
  assert.equal(validThumbnail({ dataUrl: 'data:image/webp;base64,' + 'a'.repeat(40000) }), false);
});

test('목록 세션은 커서 순서대로 페이지를 모으고 잘못된 응답 페이지는 저장하지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' }, two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const bodies = new Map([[null, { items: [one], next_cursor: 'next' }], ['next', { items: [two], next_cursor: null }]]);
  const session = new CatalogSession({ owner: 'AccountUserId_user', request: async cursor => new Response(JSON.stringify(bodies.get(cursor))),
    onPage: async () => {}, onComplete: async () => {} });
  const pages = await session.start();
  assert.deepEqual(pages.map(page => [page.cursor, page.items[0].id, page.next_cursor]),
    [[null, one.id, 'next'], ['next', two.id, null]]);
  let requests = 0;
  const broken = new CatalogSession({ request: async () => { requests++; return new Response(JSON.stringify({ items: [{ id: 'broken' }], next_cursor: null })); },
    onPage: async () => assert.fail('an invalid page must not be delivered'), onComplete: async () => {} });
  await assert.rejects(broken.start(), /Invalid reference catalog page/);
  assert.equal(broken.pages.size, 0);
  assert.equal(requests, 1, 'an invalid schema is not retried');
});

test('다운로드 동시 실행 제한과 대기 중 취소를 지킨다', async () => {
  const queue = new DownloadQueue(1);
  let release;
  const first = queue.run(() => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const controller = new AbortController();
  let ran = false;
  const cancelled = queue.run(() => { ran = true; }, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const third = queue.run(() => 'last');
  release('first');
  assert.equal(await first, 'first');
  assert.equal(await third, 'last');
  assert.equal(ran, false);
});

test('목록 캐시 전체를 한 응답으로 전달해 다음 커서 왕복을 없앤다', () => {
  const result = catalogBody({ pages: [
    { items: [ref('one')], next_cursor: 'next' },
    { items: [ref('two')], next_cursor: null },
  ] });
  assert.deepEqual(result.items.map(item => item.id), ['one', 'two']);
  assert.equal(result.next_cursor, null);
});

test('화면 밖 대기 작업보다 화면 안 작업을 먼저 시작한다', async () => {
  const queue = new DownloadQueue(1, 1);
  const order = [];
  let release;
  const first = queue.run(() => new Promise(resolve => { release = resolve; }), undefined, () => false);
  await new Promise(resolve => setImmediate(resolve));
  const background = queue.run(() => order.push('background'), undefined, () => false);
  const foreground = queue.run(() => order.push('foreground'), undefined, () => true);
  release();
  await Promise.all([first, background, foreground]);
  assert.deepEqual(order, ['foreground', 'background']);
});

test('백그라운드 작업 수를 제한하면서 화면 안 작업용 여유를 둔다', async () => {
  const queue = new DownloadQueue(3, 1);
  const releases = [];
  let backgroundStarted = 0;
  const background = Array.from({ length: 3 }, () => queue.run(() => {
    backgroundStarted += 1;
    return new Promise(resolve => releases.push(resolve));
  }, undefined, () => false));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(backgroundStarted, 1);
  assert.equal(await queue.run(() => 'visible', undefined, () => true), 'visible');
  for (let i = 0; i < 3; i++) {
    releases[i]();
    await new Promise(resolve => setImmediate(resolve));
  }
  await Promise.all(background);
  assert.equal(backgroundStarted, 3);
});

test('스크롤로 우선순위가 바뀌면 다음 작업 선택에 반영한다', async () => {
  const queue = new DownloadQueue(1, 1);
  let release;
  const first = queue.run(() => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  let visible = 'old';
  const order = [];
  const old = queue.run(() => order.push('old'), undefined, () => visible === 'old');
  const next = queue.run(() => order.push('new'), undefined, () => visible === 'new');
  visible = 'new';
  release();
  await Promise.all([first, old, next]);
  assert.deepEqual(order, ['new', 'old']);
});

test('메뉴 요청 취소와 백그라운드 다운로드의 취소를 분리한다', async () => {
  const menu = new AbortController();
  const cache = new AbortController();
  const request = new Request('data:text/plain,thumbnail', { signal: menu.signal });
  const download = detachedDownload(fetch, request, { signal: menu.signal });
  menu.abort();
  assert.equal(await (await download(cache.signal)).text(), 'thumbnail');
  cache.abort();
  await assert.rejects(download(cache.signal), { name: 'AbortError' });
});

function mockDatabase(hooks = {}) {
  const stores = new Map();
  const DELETED = Symbol('deleted');
  let schemaVersion = 0;
  const createConnection = () => {
    let closed = false;
    const db = {
      get closed() { return closed; },
      close() { closed = true; },
      createObjectStore(name) {
        if (stores.has(name)) throw new Error('Object store already exists');
        stores.set(name, new Map()); return { createIndex() {} };
      },
      transaction(name, mode) {
        if (closed) throw new DOMException('The database connection is closing.', 'InvalidStateError');
        const table = stores.get(name);
        const staged = new Map();
        let pending = 0;
        let committing = false;
        const readEntry = key => (staged.has(key) ? (staged.get(key) === DELETED ? undefined : staged.get(key)) : table.get(key));
        const allEntries = () => {
          const merged = new Map(table);
          for (const [key, value] of staged) {
            if (value === DELETED) merged.delete(key);
            else merged.set(key, value);
          }
          return [...merged.values()];
        };
        const scheduleCommit = async () => {
          if (committing || tx.aborted) return;
          committing = true;
          try {
            await hooks.commit?.(name, mode, db);
            if (tx.aborted) return;
            for (const [key, value] of staged) {
              if (value === DELETED) table.delete(key);
              else table.set(key, value);
            }
            tx.oncomplete?.();
          } catch (error) {
            tx.error = error;
            tx.onerror?.({ target: { error } });
          }
        };
        const queueRequest = run => {
          pending += 1;
          const request = { result: undefined, error: null };
          queueMicrotask(() => {
            if (tx.aborted) { pending -= 1; return; }
            try {
              request.result = run();
              request.onsuccess?.();
            } catch (error) {
              tx.aborted = true;
              request.error = error;
              tx.error = error;
              tx.onerror?.({ target: request });
            } finally {
              pending -= 1;
              if (pending === 0 && !tx.aborted) scheduleCommit();
            }
          });
          return request;
        };
        const tx = {
          abort() {
            tx.aborted = true;
            tx.error = new DOMException('Aborted', 'AbortError');
            queueMicrotask(() => tx.onabort?.({ target: tx }));
          },
          objectStore: () => ({
            get: key => queueRequest(() => readEntry(key)),
            getAll: () => queueRequest(() => allEntries()),
            getAllKeys: () => queueRequest(() => allEntries().map(record => record.key)),
            count: () => queueRequest(() => allEntries().length),
            put: record => { staged.set(record.key, structuredClone(record)); return { result: record.key }; },
            delete: key => { staged.set(key, DELETED); return {}; },
            index: field => ({
              openCursor: () => {
                const request = { result: null, error: null };
                const rows = allEntries().sort((a, b) => (a[field] ?? 0) - (b[field] ?? 0));
                let index = 0;
                const step = () => {
                  pending += 1;
                  queueMicrotask(() => {
                    if (tx.aborted) { pending -= 1; return; }
                    try {
                      if (index < rows.length) {
                        const value = rows[index++];
                        request.result = { value, delete: () => { staged.set(value.key, DELETED); }, continue: () => step() };
                      } else request.result = null;
                      request.onsuccess?.();
                    } catch (error) {
                      tx.aborted = true;
                      request.error = error;
                      tx.error = error;
                      tx.onerror?.({ target: request });
                    } finally {
                      pending -= 1;
                      if (pending === 0 && !tx.aborted) scheduleCommit();
                    }
                  });
                };
                step();
                return request;
              },
            }),
          }),
        };
        queueMicrotask(() => {
          if (pending === 0 && !tx.aborted) scheduleCommit();
        });
        return tx;
      },
    };
    return db;
  };
  return { stores, open(name, version = 1) {
    const db = createConnection();
    const request = { result: db };
    queueMicrotask(() => {
      if (version > schemaVersion) {
        const oldVersion = schemaVersion; schemaVersion = version;
        request.onupgradeneeded?.({ oldVersion });
      }
      request.onsuccess?.();
    });
    return request;
  } };
}

test('실제 fetch 래퍼가 재열기 캐시를 먼저 반환하고 백그라운드 갱신·계정 전환을 구분한다', async () => {
  const calls = [];
  const { window } = loadRuntime({ fetch: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname !== '/backend-api/files/library/reference-images') return new Response('{}', { status: 404 });
    const account = new Headers(init?.headers).get('ChatGPT-Account-ID');
    calls.push([url.searchParams.get('cursor'), account, init?.method || 'GET']);
    if (init?.method === 'POST') return new Response('{}');
    const next = url.searchParams.has('cursor');
    const item = { ...ref(next ? 'two' : 'one'), id: `AccountUserId_${account}~refimage_${next ? 'two' : 'one'}` };
    return new Response(JSON.stringify({ items: [item], next_cursor: next ? null : 'tail' }));
  } });
  const url = 'https://chatgpt.com/backend-api/files/library/reference-images?limit=50';
  const options = account => ({ headers: { 'ChatGPT-Account-ID': account } });
  await window.fetch(url, options('a'));
  await window.fetch(url + '&cursor=tail', options('a'));
  assert.equal(calls.length, 2);
  const warm = await (await window.fetch(url, options('a'))).json();
  assert.equal(calls.length, 2, 'warm reopen inside 30 minutes must not refresh');
  assert.equal(warm.items.length, 2);
  assert.equal(warm.next_cursor, null);
  await until(() => !window.__referenceMenuFastStatus().backgroundCatalogRefreshes, 'background refresh did not finish');
  const other = await (await window.fetch(url, options('b'))).json();
  assert.equal(calls.filter(([cursor, account]) => cursor === null && account === 'b').length, 1, 'another account must be verified live');
  assert.ok(other.items.every(item => item.id.startsWith('AccountUserId_b~')));
  await window.fetch(url + '&cursor=tail', options('b'));
  await window.fetch(url, { ...options('b'), method: 'POST' });
  await new Promise(resolve => setImmediate(resolve));
  const beforeRefresh = calls.filter(([cursor, , method]) => cursor === null && method === 'GET').length;
  await window.fetch(url, options('b'));
  assert.equal(calls.filter(([cursor, , method]) => cursor === null && method === 'GET').length, beforeRefresh + 1, 'invalidated catalog must be verified live');
});

test('진행률은 참조 ID로 중복을 제거하고 공유 파일은 각 참조의 완료로 센다', () => {
  const inventory = new ThumbnailInventory();
  const one = ref('one');
  const alias = { ...one, id: 'alias' };
  inventory.register([one, one, alias, ref('two')]);
  assert.deepEqual(inventory.summary(), { total: null, discovered: 3, ready: 0, failed: 0, pending: 3, complete: false });
  inventory.mark('file_one', 'ready');
  inventory.mark('file_two', 'failed');
  inventory.finish([one, alias, ref('two')]);
  assert.deepEqual(inventory.summary(), { total: 3, discovered: 3, ready: 2, failed: 1, pending: 0, complete: false });
  inventory.finish([alias]);
  assert.equal(inventory.summary().complete, true);
  inventory.register([{ ...alias, asset_pointer: 'sediment://file_new' }]);
  assert.equal(inventory.summary().ready, 0, 'a changed file invalidates the old completion');
});

test('목록 페이지는 즉시 전달하고 메뉴 대기 취소와 별도로 끝까지 수집한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const calls = [];
  const received = [];
  let releaseTail;
  const session = new CatalogSession({ owner: 'AccountUserId_user',
    request: async cursor => {
      calls.push(cursor);
      if (cursor === null) return new Response(JSON.stringify({ items: [one], next_cursor: 'tail' }));
      return new Promise(resolve => { releaseTail = () => resolve(new Response(JSON.stringify({ items: [two], next_cursor: null }))); });
    }, onPage: items => received.push(items[0].id), onComplete() {} });
  const done = session.start();
  await session.page(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received, [one.id]);
  const menu = new AbortController();
  const nativeWaiting = waitWithSignal(session.page('tail'), menu.signal);
  const rejected = assert.rejects(nativeWaiting, { name: 'AbortError' });
  menu.abort();
  await rejected;
  assert.equal(session.controller.signal.aborted, false);
  releaseTail();
  assert.equal((await done).length, 2);
  assert.deepEqual(calls, [null, 'tail'], 'native callers and worker share each cursor request');
  assert.deepEqual(received, [one.id, two.id]);
});

async function until(predicate, message) {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setImmediate(resolve));
  }
}

function cacheWorkerHarness({ pages, commit, request, lookup, visible = [], database, storageTimeoutMs, storageRetryMs, storageReopenMs,
  managed = false, chatStorage = stateStorage(), href = 'https://chatgpt.com/c/test', image, mutationStatus = 200,
  querySelectorAll = () => [] } = {}) {
  const calls = { metadata: [], lookups: [], images: [], requestHeaders: [] };
  const references = [...pages.values()].flatMap(page => page.items);
  const listeners = new Map();
  const { window, context } = loadRuntime({ managed, href, fetch: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    const signal = init?.signal || (input instanceof Request ? input.signal : undefined);
    calls.requestHeaders.push({ pathname: url.pathname, headers });
    if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
    if (url.pathname.startsWith('/backend-api/conversation/')) return new Response('{}', {status:mutationStatus});
    if (url.pathname.endsWith('/reference-images')) {
      const cursor = url.searchParams.get('cursor');
      calls.metadata.push(cursor);
      if (request) return request(cursor, signal, headers);
      return new Response(JSON.stringify(pages.get(cursor)));
    }
    if (url.pathname.endsWith('/thumbnail_url')) {
      const id = decodeURIComponent(url.pathname.split('/').at(-2));
      calls.lookups.push(id);
      if (lookup) return lookup(id, signal, headers);
      const item = references.find(item => item.id === id);
      return new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=' + item.asset_pointer.slice('sediment://'.length) }));
    }
    if (url.pathname.endsWith('/estuary/content')) {
      calls.images.push(url.searchParams.get('id'));
      if (image) return image(url.searchParams.get('id'), signal, headers);
      return new Response('valid-image', { headers: { 'Content-Type': 'image/png' } });
    }
    throw new Error('Unexpected test request');
  }, indexedDB: database || mockDatabase({ commit }), Blob, innerHeight: 1000,
    document: { querySelectorAll, createElement: tag => {
      assert.equal(tag, 'canvas');
      return { getContext: () => ({ drawImage() {} }), toBlob(callback) { callback(new Blob(['scaled-preview'], {type:'image/webp'})); }, toDataURL() {
        assert.equal(this.width, 48); assert.equal(this.height, 48);
        return 'data:image/webp;base64,YWJj';
      } };
    } },
    createImageBitmap: async blob => {
      assert.equal(await blob.text(), 'valid-image');
      return { width: 900, height: 1200, close() {} };
    }, setTimeout: (fn, ms, ...args) => setTimeout(fn,
      storageTimeoutMs && ms === 5000 ? storageTimeoutMs : storageRetryMs && ms === 1000 ? storageRetryMs :
        storageReopenMs && ms >= CONFIG.storageReopenSeconds * 1000 ? storageReopenMs : ms, ...args),
    window: context => ({ localStorage: chatStorage,
      addEventListener: (type, handler) => {
        const set = listeners.get(type) || new Set();
        set.add(handler);
        listeners.set(type, set);
      },
      removeEventListener: (type, handler) => { listeners.get(type)?.delete(handler); },
      history: { pushState(data, unused, value) { context.location.href = new URL(value, context.location.href).href; },
        replaceState(data, unused, value) { context.location.href = new URL(value, context.location.href).href; } } }),
    expose: ['window.testSession = cacheSession;', `thumbnailLoader.visibleFiles = new Set(${JSON.stringify(visible)});`,
      'window.testCache = thumbnailCache;', 'window.testCatalog = catalogController;', 'window.testMenus = mountedMenus;',
      'window.testMenuController = menuController;'] });
  return { window, calls, status: () => window.__referenceMenuFastStatus(),
    session: window.testSession, chatStorage, database: context.indexedDB,
    navigate: path => window.history.pushState(null, '', path),
    event: (type, value = {}) => { for (const fn of listeners.get(type) || []) fn(value); },
    login: () => window.fetch('https://chatgpt.com/backend-api/me', {headers:{ Authorization:'Bearer test-only', 'ChatGPT-Account-ID':'account' }}),
    cache: window.testCache,
    catalog: window.testCatalog, menus: window.testMenus, menuController: window.testMenuController,
    open: signal => window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', {
      headers: { 'ChatGPT-Account-ID': 'account' }, signal,
    }) };
}

// A disk catalog for the logged-in user, as a caching chat would have saved it.
function seedCatalog(database, items, { account = 'account', identity = 'initial-user', ageMinutes = 31 } = {}) {
  const key = JSON.stringify(['AccountUserId_user', account]);
  database.stores.get('catalogs').set(key, { key, savedAt: Date.now() - ageMinutes * 60 * 1000, identity,
    pages: [{ cursor: null, items, next_cursor: null }] });
  return key;
}

async function cachedAccountHarness({ cached, latest = cached, request, cacheIdentity = 'initial-user', account = 'account', ageMinutes = 31 } = {}) {
  const database = mockDatabase();
  const pages = new Map([[null, { items: latest, next_cursor: null }]]);
  const h = cacheWorkerHarness({ database, pages, request, lookup: async id => {
    const reference = [...cached, ...latest].find(item => item.id === id);
    return new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=' + reference.asset_pointer.slice('sediment://'.length) }));
  } });
  await new Promise(resolve => setImmediate(resolve));
  const key = seedCatalog(database, cached, { account, identity: cacheIdentity, ageMinutes });
  await h.window.fetch('https://chatgpt.com/backend-api/me');
  await until(() => h.status().identityReady, 'current user not observed');
  return { ...h, database, pages, key };
}

test('전체 파이프라인은 작은/큰 캐시에 원본을 공유하고 RAM을 채우지 않으며 다음 탭에서 다운로드를 생략한다',async()=>{
  const items=['one','two','three'].map(name=>({...ref(name),id:`AccountUserId_user~refimage_${name}`}));
  const pages=new Map([[null,{items,next_cursor:null}]]),database=mockDatabase();
  const h=cacheWorkerHarness({pages,database});await h.open();
  await until(()=>h.status().thumbnailProgress.complete&&h.status().previewProgress.complete,'both caches did not finish');
  assert.equal(h.calls.images.length,3,'each original should be fetched once for both sizes');
  assert.equal(h.status().hoverPreviewCached,0,'prefetch must not make object URLs');
  assert.equal(database.stores.get('previews').size,3);
  for(const record of database.stores.get('previews').values()) {
    assert.equal(record.width,255);assert.equal(record.height,340);assert.match(record.processing,/medium/);
  }
  const second=cacheWorkerHarness({pages,database});await second.open();
  await until(()=>second.status().thumbnailProgress.complete&&second.status().previewProgress.complete,'disk cache was not reused');
  assert.equal(second.calls.images.length,0);assert.equal(second.status().hoverPreviewCached,0);
  h.cache.accessWrites.clear();second.cache.accessWrites.clear();
});

test('첫 페이지의 큰 캐싱은 전체 목록을 기다리지 않고 메뉴 취소 뒤에도 끝까지 진행한다',async()=>{
  const one={...ref('one'),id:'AccountUserId_user~refimage_one'},two={...ref('two'),id:'AccountUserId_user~refimage_two'};
  const pages=new Map([[null,{items:[one],next_cursor:'tail'}],['tail',{items:[two],next_cursor:null}]]);
  let release;
  const h=cacheWorkerHarness({pages,request:cursor=>cursor===null?Promise.resolve(new Response(JSON.stringify(pages.get(null)))):
    new Promise(resolve=>{release=()=>resolve(new Response(JSON.stringify(pages.get('tail'))));})});
  const menu=new AbortController();await h.open(menu.signal);
  await until(()=>release&&h.status().previewProgress.ready===1,'first-page preview did not persist');
  assert.equal(h.status().previewProgress.total,null);
  const tail=h.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?cursor=tail',{
    headers:{'ChatGPT-Account-ID':'account'},signal:menu.signal});
  const cancelled=assert.rejects(tail,{name:'AbortError'});menu.abort();await cancelled;release();
  await until(()=>h.status().previewProgress.complete,'closing a menu stopped preview prefetch');
  assert.equal(h.status().previewProgress.ready,2);assert.equal(h.status().previewProgress.total,2);
  h.cache.accessWrites.clear();
});

test('새 탭에서도 사용자·계정이 맞는 디스크 목록을 서버 응답 전에 반환한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  let release;
  const h = await cachedAccountHarness({ cached: [one], request: () => new Promise(resolve => {
    release = () => resolve(new Response(JSON.stringify({ items: [one], next_cursor: null })));
  }) });
  const first = await h.open();
  assert.equal((await first.json()).items[0].id, one.id);
  assert.equal(h.status().thumbnailProgress.total, 1);
  assert.equal(h.status().backgroundCatalogRefreshes, 1);
  const second = await h.open();
  assert.equal((await second.json()).items.length, 1);
  assert.deepEqual(h.calls.metadata, [null], 'concurrent cache readers must share the background refresh');
  release();
  await until(() => !h.status().backgroundCatalogRefreshes, 'refresh did not finish');
  h.cache.accessWrites.clear();
});

test('수동 새로고침은 진행 조회를 취소하고 첫 페이지부터 다시 시작하며 완료·실패 뒤 재시도한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  let mode = 'ready';
  const held = [];
  const h = await cachedAccountHarness({ cached: [one], request: (cursor, signal) => {
    if (mode === 'hold') return new Promise(resolve => { held.push({ cursor, signal, release: () => resolve(new Response(JSON.stringify({ items: [one], next_cursor: null }))) }); });
    return Promise.resolve(mode === 'fail' ? new Response('{}', { status: 403 }) :
      new Response(JSON.stringify({ items: [one], next_cursor: null })));
  } });
  await h.open();
  await until(() => !h.status().backgroundCatalogRefreshes, 'initial refresh did not finish');
  const attributes = {};
  const menu = { isConnected: true, querySelector: () => null, getBoundingClientRect: () => ({ top: 0, bottom: 300 }) };
  const state = { menu, filteredRows: [], status: {}, input: { value: '' }, refresh: {
    setAttribute(key, value) { attributes[key] = value; },
  } };
  h.menus.set(menu, state);
  try {
    mode = 'hold';
    const before = h.calls.metadata.length;
    const session = h.menuController.refreshList(state);
    assert.equal(state.refresh.disabled, false, 'the busy button must remain clickable');
    assert.equal(attributes['aria-busy'], 'true');
    await until(() => held.length === 1, 'manual refresh not started');
    const restarted = h.menuController.refreshList(state);
    assert.notEqual(restarted, session);
    assert.equal(session.controller.signal.aborted, true);
    assert.equal(held[0].signal.aborted, true, 'abort the actual HTTP request');
    await until(() => held.length === 2, 'replacement refresh not started');
    assert.deepEqual(held.map(job => job.cursor), [null, null]);
    assert.equal(h.calls.metadata.length, before + 2);
    assert.equal(h.status().thumbnailProgress.total, 1, 'cached snapshot stays visible');
    held[1].release();
    await until(() => attributes['aria-busy'] === 'false', 'button stayed busy after completion');
    held[0].release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.catalog.sessions.get(h.key), restarted, 'late cancelled response cannot replace the new session');
    assert.equal(attributes['aria-busy'], 'false');
    mode = 'fail'; h.menuController.refreshList(state);
    assert.equal(attributes['aria-busy'], 'true');
    await until(() => h.status().catalogFetchFailed && attributes['aria-busy'] === 'false', 'failure left button stuck');
    mode = 'ready'; h.menuController.refreshList(state);
    await until(() => attributes['aria-busy'] === 'false' && !h.status().catalogFetchFailed, 'retry did not restore button');
  } finally { h.menus.clear(); h.cache.accessWrites.clear(); }
});

test('초기 목록의 페이지 대기는 연속 재시작을 따라가며 이전 커서를 재사용하거나 항목을 중복하지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const updated = { ...one, entity_name: 'updated' };
  let restarting = false, oldTail;
  const roots = [];
  const h = cacheWorkerHarness({ pages: new Map([
    [null, { items: [one], next_cursor: 'old-tail' }], ['old-tail', { items: [two], next_cursor: null }],
  ]), request: (cursor, signal) => {
    if (!restarting && cursor === null) return Promise.resolve(new Response(JSON.stringify({ items: [one], next_cursor: 'old-tail' })));
    if (!restarting) return new Promise(resolve => { oldTail = { signal, release: () => resolve(new Response(JSON.stringify({ items: [one], next_cursor: null }))) }; });
    if (cursor === null) return new Promise(resolve => { roots.push({ signal, release: () => resolve(new Response(JSON.stringify({ items: [two], next_cursor: 'new-tail' }))) }); });
    assert.equal(cursor, 'new-tail', 'the new traversal must use only its own cursor');
    return Promise.resolve(new Response(JSON.stringify({ items: [updated], next_cursor: null })));
  } });
  assert.equal((await (await h.open()).json()).items[0].id, one.id);
  await until(() => oldTail, 'old tail not waiting');
  const native = signal => h.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?cursor=old-tail', {
    headers: { 'ChatGPT-Account-ID': 'account' }, signal,
  });
  const result = native().then(response => response.json()).then(body => ({ body }), error => ({ error }));
  const cancelled = new AbortController();
  const abandoned = assert.rejects(native(cancelled.signal), { name: 'AbortError' });
  const state = { status: {}, input: { value: '' } };
  restarting = true;
  h.menuController.refreshList(state);
  await until(() => roots.length === 1, 'first replacement not started');
  h.menuController.refreshList(state);
  await until(() => roots.length === 2, 'second replacement not started');
  assert.equal(oldTail.signal.aborted, true);
  assert.equal(roots[0].signal.aborted, true);
  cancelled.abort(); await abandoned;
  assert.equal(roots[1].signal.aborted, false, 'closing a waiter must not cancel the new worker');
  roots[1].release();
  const outcome = await result;
  assert.equal(outcome.error, undefined);
  assert.deepEqual(outcome.body.items.map(item => item.id), [two.id], 'earlier delivered reference IDs are excluded');
  assert.equal(outcome.body.next_cursor, null);
  await until(() => h.status().thumbnailProgress.complete, 'new snapshot did not finish');
  assert.equal(h.catalog.index.byId.get(one.id).entity_name, 'updated');
  roots[0].release(); oldTail.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.catalog.index.byId.get(one.id).entity_name, 'updated', 'late cancelled responses cannot overwrite the new snapshot');
  assert.equal(h.status().catalogFetchFailed, false);
  assert.deepEqual(h.calls.metadata, [null, 'old-tail', null, null, 'new-tail']);
  h.cache.accessWrites.clear();
});

test('백그라운드 조회 실패는 캐시 목록을 지우지 않고 실패 상태만 남긴다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = await cachedAccountHarness({ cached: [one], request: async () => new Response('{}', { status: 403 }) });
  assert.equal((await (await h.open()).json()).items.length, 1);
  await until(() => h.status().catalogFetchFailed, 'refresh failure not reported');
  assert.equal(h.status().thumbnailProgress.total, 1);
  assert.equal(h.catalog.index.byId.has(one.id), true);
  assert.equal(h.catalog.records.has(h.key), true);
  h.cache.accessWrites.clear();
});

test('앱이 자체 목록을 재사용해 fetch하지 않아도 열기 클릭은 갱신을 시작한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = await cachedAccountHarness({ cached: [one] });
  await h.open();
  await until(() => !h.status().backgroundCatalogRefreshes, 'initial refresh did not complete');
  const before = h.calls.metadata.length;
  h.catalog.records.get(h.key).savedAt -= 31 * 60 * 1000;
  h.catalog.refreshOnOpen(); h.catalog.refreshOnOpen();
  assert.equal((await (await h.open()).json()).items.length, 1);
  await until(() => h.calls.metadata.length > before, 'cached app reopen did not refresh');
  await until(() => !h.status().backgroundCatalogRefreshes, 'reopen refresh did not complete');
  assert.equal(h.calls.metadata.length, before + 1, 'one shared refresh per open burst');
  h.cache.accessWrites.clear();
});

test('다른 사용자·다른 계정의 디스크 목록은 캐시 우선 응답에 사용하지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  for (const options of [{ cacheIdentity: 'other-user' }, { account: 'other-account' }]) {
    const h = await cachedAccountHarness({ cached: [one], latest: [two], ...options });
    const body = await (await h.open()).json();
    assert.equal(body.items[0].id, two.id);
    assert.equal(h.status().catalogHits, 0);
    await until(() => !h.status().backgroundCatalogRefreshes, 'cold catalog did not finish');
    h.cache.accessWrites.clear();
  }
});

test('최신 목록은 진행 중인 앱 응답 뒤 반영해 이전 캐시 응답의 덮어쓰기를 막는다', async () => {
  const fixture = nativeFixture();
  const changed = { ...fixture.item, entity_name: 'renamed' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  let releaseRefresh, releaseNative;
  fixture.query.promise = new Promise(resolve => { releaseNative = resolve; });
  const h = await cachedAccountHarness({ cached: [fixture.item], latest: [changed, two], request: () => new Promise(resolve => {
    releaseRefresh = () => resolve(new Response(JSON.stringify({ items: [changed, two], next_cursor: null })));
  }) });
  await h.open();
  const row = { __reactFiber$test: fixture.fiber };
  const menu = { isConnected: true, querySelector: () => row, getBoundingClientRect: () => ({ top: 0, bottom: 300 }) };
  h.menus.set(menu, { menu, status: {}, matched: 1, filteredRows: [], references: new Map() });
  releaseRefresh();
  await until(() => !h.status().backgroundCatalogRefreshes, 'refresh did not finish');
  assert.equal(fixture.query.state.data, undefined, 'do not race the native cache response');
  releaseNative();
  await until(() => fixture.query.state.data?.length === 2, 'fresh query was not published');
  assert.equal(fixture.query.state.data[0].entity_name, 'renamed');
  assert.equal(h.catalog.index.byName.has('renamed'), true);
  assert.equal(h.catalog.index.byName.has('one'), false);
  h.menus.clear(); h.cache.accessWrites.clear();
});

test('다음 목록 페이지를 기다리는 중에도 캐싱하며 저장 커밋 전에는 완료로 세지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const alias = { ...one, id: 'AccountUserId_user~refimage_alias' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const pages = new Map([[null, { items: [one, alias], next_cursor: 'tail' }], ['tail', { items: [two], next_cursor: null }]]);
  let releaseTail;
  let releaseCommit;
  let heldCommit = false;
  const h = cacheWorkerHarness({ pages,
    request: async cursor => cursor === null ? new Response(JSON.stringify(pages.get(cursor))) : new Promise(resolve => {
      releaseTail = () => resolve(new Response(JSON.stringify(pages.get(cursor))));
    }), commit: async (store, mode) => {
      if (store === 'thumbnails' && mode === 'readwrite' && !heldCommit) {
        heldCommit = true;
        await new Promise(resolve => { releaseCommit = resolve; });
      }
    } });
  const menu = new AbortController();
  await h.open(menu.signal);
  await until(() => releaseCommit && releaseTail, 'first-page thumbnail should start before the final page');
  assert.equal(h.calls.images.length, 1);
  assert.equal(h.status().thumbnailProgress.ready, 0);
  assert.equal(h.status().thumbnailProgress.total, null, 'total is unknown while a cursor remains');
  releaseCommit();
  await until(() => h.status().thumbnailProgress.ready === 2, 'both aliases should share the persisted thumbnail');
  const nativeTail = h.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50&cursor=tail', {
    headers: { 'ChatGPT-Account-ID': 'account' }, signal: menu.signal,
  });
  const cancelled = assert.rejects(nativeTail, { name: 'AbortError' });
  menu.abort();
  await cancelled;
  releaseTail();
  await until(() => h.status().thumbnailProgress.complete, 'worker must finish metadata and images after closing');
  assert.deepEqual(JSON.parse(JSON.stringify(h.status().thumbnailProgress)), { total: 3, discovered: 3, ready: 3, failed: 0, pending: 0, complete: true });
  assert.deepEqual(h.calls.metadata, [null, 'tail']);
  assert.equal(h.calls.images.length, 2, 'two references with the same file must not download it twice');
});

test('모든 목록 페이지를 받으면 디스크 저장이 멈춰 있어도 전체 수를 확정한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  let releaseCatalog;
  const h = cacheWorkerHarness({ pages: new Map([
    [null, { items: [one], next_cursor: 'tail' }], ['tail', { items: [two], next_cursor: null }],
  ]), commit: async (store, mode) => {
    if (store === 'catalogs' && mode === 'readwrite') await new Promise(resolve => { releaseCatalog = resolve; });
  } });
  await h.open();
  await until(() => releaseCatalog && h.status().collectedPages === 2, 'final catalog page not received');
  try {
    assert.equal(h.status().thumbnailProgress.total, 2, 'metadata completion must not depend on a disk commit');
    assert.equal(h.status().backgroundCatalogRefreshes, 0);
  } finally { releaseCatalog(); }
});

test('캐시 읽기가 복구되면 현재 오류만 지우고 마지막 실패는 진단 기록에 남긴다', async () => {
  let fail = true;
  const h = cacheWorkerHarness({ pages: new Map(), commit: (store, mode) => {
    if (store === 'catalogs' && mode === 'readonly' && fail) throw new Error('temporary read failure');
  } });
  const storage = h.cache.storage;
  await assert.rejects(storage.get('catalogs', 'missing'), /temporary/);
  assert.equal(h.status().cacheStorageError.operation, 'catalogs:readonly');
  assert.equal(storage.checkingReads, true);
  fail = false;
  await storage.get('catalogs', 'missing');
  assert.equal(h.status().cacheStorageError, null);
  assert.equal(h.status().cacheStorageLastFailure.operation, 'catalogs:readonly');
  assert.equal(storage.retries.size, 0, 'successful read cancels the scheduled retry');
  assert.equal(storage.checkingReads, false);
});

test('서버 우회 후 시간 초과 난 목록 읽기를 한 번 재확인하고 성공하면 경고를 지운다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  let reads = 0;
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]),
    storageTimeoutMs: 15, storageRetryMs: 40, commit: async (store, mode) => {
      if (store === 'catalogs' && mode === 'readonly' && ++reads === 1) await new Promise(() => {});
    } });
  await h.open();
  await until(() => h.status().thumbnailProgress.complete, 'server fallback did not complete');
  assert.equal(h.status().cacheStorageError.operation, 'catalogs:readonly', 'unrelated writes cannot clear a read failure');
  await until(() => reads === 2 && h.status().cacheStorageError === null && !h.cache.storage.checkingReads,
    'successful background recheck did not clear warning');
  assert.equal(h.status().cacheStorageLastFailure.reason, 'timeout');
  assert.equal(h.calls.images.length, 1, 'the health check must not redownload images');
});

test('지속되는 읽기 실패는 한 번만 자동 재시도하며 쓰기 오류는 다른 읽기 성공으로 지우지 않는다', async () => {
  let reads = 0, writes = 0;
  const h = cacheWorkerHarness({ pages: new Map(), storageRetryMs: 10, commit: (store, mode) => {
    if (store === 'catalogs' && mode === 'readonly') { reads++; throw new Error('persistent failure'); }
    if (store === 'thumbnails' && mode === 'readwrite') { writes++; throw new Error('write failure'); }
  } });
  const storage = h.cache.storage;
  await assert.rejects(storage.get('catalogs', 'missing'));
  await until(() => reads === 2 && storage.retries.size === 0, 'read retry did not settle');
  await assert.rejects(storage.put('thumbnails', { key: 'test' }));
  await storage.get('thumbnails', 'test');
  assert.equal(h.status().cacheStorageError.operation, 'thumbnails:readwrite');
  assert.equal(storage.errors.size, 2, 'unresolved failures remain separate by store and access mode');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(reads, 2); assert.equal(writes, 1, 'writes must never be replayed automatically');
});

test('먼저 시작한 작업의 늦은 성공이나 실패가 새 캐시 상태를 덮어쓰지 않는다', async () => {
  let release, fail = false;
  const h = cacheWorkerHarness({ pages: new Map(), commit: async () => {
    if (!release) await new Promise(resolve => { release = resolve; });
    else if (fail) throw new Error('new failure');
  } });
  const storage = h.cache.storage;
  const older = storage.request('catalogs', 'readonly', table => table.get('missing'), false);
  await until(() => release, 'first transaction not started');
  fail = true;
  await assert.rejects(storage.request('catalogs', 'readonly', table => table.get('missing'), false));
  release(); await older;
  assert.equal(h.status().cacheStorageError.operation, 'catalogs:readonly', 'older success cannot hide a newer failure');
  let rejectCommit, attempts = 0;
  const next = cacheWorkerHarness({ pages: new Map(), commit: async () => {
    if (++attempts === 1) await new Promise((resolve, reject) => { rejectCommit = reject; });
  } });
  const late = assert.rejects(next.cache.storage.request('catalogs', 'readonly', table => table.get('missing'), false));
  await until(() => rejectCommit, 'older transaction not started');
  await next.cache.storage.get('catalogs', 'missing');
  rejectCommit(new Error('older failure')); await late;
  assert.equal(next.status().cacheStorageError, null, 'older failure cannot replace a newer successful read');
});

test('IndexedDB 열기가 무응답이어도 시간 제한 뒤 서버 목록의 전체 수를 확정한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const h = cacheWorkerHarness({ pages: new Map([
    [null, { items: [one], next_cursor: 'tail' }], ['tail', { items: [two], next_cursor: null }],
  ]), database: { open: () => ({}) }, storageTimeoutMs: 20 });
  await h.open();
  await until(() => h.status().thumbnailProgress.total === 2 && h.status().backgroundCatalogRefreshes === 0, 'DB open blocked pagination');
  await until(() => h.status().thumbnailProgress.failed === 2, 'cache jobs did not settle');
  assert.deepEqual(h.calls.metadata, [null, 'tail']);
  assert.equal(h.status().cacheStorageError.reason, 'timeout');
  assert.equal(h.status().thumbnailProgress.ready, 0);
});

test('목록 캐시 읽기가 무응답이어도 서버 조회로 진행하고 목록을 완성한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]), storageTimeoutMs: 20,
    commit: async (store, mode) => { if (store === 'catalogs' && mode === 'readonly') await new Promise(() => {}); } });
  await h.open();
  await until(() => h.status().thumbnailProgress.complete, 'DB read blocked completion');
  assert.equal(h.status().cacheStorageError.operation, 'catalogs:readonly');
  assert.equal(h.status().cacheStorageError.reason, 'timeout');
});

test('썸네일 저장이 무응답이면 시간 초과로 실패 처리하며 전체 수는 유지한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]), storageTimeoutMs: 20,
    commit: async (store, mode) => { if (store === 'thumbnails' && mode === 'readwrite') await new Promise(() => {}); } });
  await h.open();
  await until(() => h.status().thumbnailProgress.failed === 1, 'stalled disk commit remained pending');
  assert.equal(h.status().thumbnailProgress.total, 1);
  assert.equal(h.status().thumbnailProgress.ready, 0);
  assert.equal(h.status().cacheStorageError.reason, 'timeout');
  assert.equal(h.status().cacheStorageFailed, true);
  assert.equal(h.calls.images.length, 1);
});

test('IndexedDB 접근이 즉시 거부돼도 원래 목록은 정상 응답한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]),
    database: { open() { throw new DOMException('Denied', 'SecurityError'); } } });
  assert.equal((await (await h.open()).json()).items.length, 1);
  await until(() => h.status().thumbnailProgress.total === 1, 'storage denial blocked catalog');
  assert.equal(h.status().cacheStorageError.reason, 'unavailable', 'an open failure is a lost connection');
});

test('첫 목록 요청이 HTTP 오류거나 거부되면 확인 중 대신 조회 실패 상태를 남긴다', async () => {
  const pages = new Map([[null, { items: [], next_cursor: null }]]);
  const denied = cacheWorkerHarness({ pages, request: async () => new Response('{}', { status: 403 }) });
  assert.equal((await denied.open()).status, 403);
  assert.equal(denied.status().catalogFetchFailed, true);
  assert.equal(denied.status().thumbnailProgress.total, null);
  const offline = cacheWorkerHarness({ pages, request: async () => { throw new TypeError('Network request failed'); } });
  await assert.rejects(offline.open(), /Network request failed/);
  assert.equal(offline.status().catalogFetchFailed, true);
});

test('IndexedDB 저장 실패는 다운로드 완료나 100% 캐싱으로 표시하지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]),
    commit: async (store, mode) => { if (store === 'thumbnails' && mode === 'readwrite') throw new Error('QuotaExceededError'); } });
  await h.open();
  await until(() => h.status().thumbnailProgress.failed === 1, 'storage failure must settle as failed');
  assert.equal(h.status().thumbnailProgress.total, 1);
  assert.equal(h.status().thumbnailProgress.ready, 0);
  assert.equal(h.status().thumbnailProgress.complete, false);
  assert.equal(h.status().cacheStorageFailed, true);
  assert.equal(h.calls.images.length, 1, 'do not redownload repeatedly when storage cannot commit');
});

test('실제 캐시 접근 시각 묶음은 이미지·저장 시각을 보존하며 삭제한 레코드를 되살리지 않는다', async () => {
  const commits = [];
  const database = mockDatabase({ commit: (store, mode) => commits.push([store, mode]) });
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]), database });
  await h.open(); await until(() => h.status().thumbnailProgress.complete, 'initial thumbnail did not commit');
  const table = database.stores.get('thumbnails');
  const original = [...table.values()][0];
  const later = original.accessedAt + CONFIG.accessWriteIntervalMs + 1000;
  commits.length = 0;
  for (let i = 0; i < 100; i++) h.cache.accessWrites.touch(original.key, later + i);
  await h.cache.accessWrites.flush();
  assert.equal(commits.filter(([store, mode]) => store === 'thumbnails' && mode === 'readwrite').length, 1);
  const updated = table.get(original.key);
  assert.equal(updated.dataUrl, original.dataUrl);
  assert.equal(updated.savedAt, original.savedAt);
  assert.equal(updated.accessedAt, later + 99);
  table.delete(original.key);
  h.cache.accessWrites.touch(original.key, later + CONFIG.accessWriteIntervalMs + 1000); await h.cache.accessWrites.flush();
  assert.equal(table.has(original.key), false);
  h.cache.accessWrites.clear();
});

test('연속 스크롤의 그리기는 프레임당 한 번만 예약하고 닫힌 메뉴는 그리지 않는다', async () => {
  const frames = [];
  let measurements = 0;
  const { window } = loadRuntime({ fetch: async () => new Response('{}'), innerHeight: 1000, document: { hidden: false },
    requestAnimationFrame: fn => frames.push(fn), expose: ['window.testMenu = menuController;'] });
  const state = { rows: [], filteredRows: [], references: new Map(), menu: { isConnected: true, getBoundingClientRect: () => {
    measurements++; return { top: 0, bottom: 300 };
  } } };
  window.testMenu.mounted.set(state.menu, state);
  for (let i = 0; i < 100; i++) window.testMenu.scheduleMenuPaint(state);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(measurements, 1);
  await new Promise(resolve => setImmediate(resolve));
  const afterPump = measurements;
  window.testMenu.scheduleMenuPaint(state); state.menu.isConnected = false;
  frames.shift()();
  assert.equal(measurements, afterPump);
  assert.equal(state.paintScheduled, false);
  window.testMenu.mounted.delete(state.menu);
});

test('첫 페이지 응답 전에 메뉴를 닫아도 검증 후 전체 캐싱을 이어간다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const pages = new Map([[null, { items: [one], next_cursor: null }]]);
  let releaseFirst;
  const h = cacheWorkerHarness({ pages, request: () => new Promise(resolve => {
    releaseFirst = () => resolve(new Response(JSON.stringify(pages.get(null))));
  }) });
  const menu = new AbortController();
  const opening = h.open(menu.signal);
  await until(() => releaseFirst, 'first request did not start');
  const cancelled = assert.rejects(opening, { name: 'AbortError' });
  menu.abort();
  releaseFirst();
  await cancelled;
  await until(() => h.status().thumbnailProgress.complete, 'bootstrap should remain independent of the popup');
  assert.equal(h.status().thumbnailProgress.ready, 1);
});

test('다른 소유자의 페이지와 반복 커서는 완성된 전체 목록으로 취급하지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  let completed = false;
  let received = 0;
  const foreign = new CatalogSession({ owner: 'AccountUserId_user', request: async () => new Response(JSON.stringify({
    items: [{ ...one, id: 'AccountUserId_other~refimage_one' }], next_cursor: null,
  })), onPage: () => { received++; }, onComplete: () => { completed = true; } });
  await assert.rejects(foreign.start(), /Invalid reference catalog/);
  assert.equal(received, 0);
  assert.equal(completed, false);
  const cycle = new CatalogSession({ owner: 'AccountUserId_user', request: async cursor => new Response(JSON.stringify({
    items: [one], next_cursor: cursor === null ? 'tail' : 'tail',
  })), onPage() {}, onComplete: () => { completed = true; } });
  await assert.rejects(cycle.start(), /Repeated reference cursor/);
  assert.equal(completed, false);
});

test('화면 밖 다운로드가 진행 중이어도 보이는 참조가 먼저 캐시에 저장된다', async () => {
  const items = ['one', 'two', 'three', 'visible'].map(name => ({ ...ref(name), id: `AccountUserId_user~refimage_${name}` }));
  const releases = [];
  let allowBackground = false;
  const h = cacheWorkerHarness({ pages: new Map([[null, { items, next_cursor: null }]]), visible: ['file_visible'],
    lookup: id => {
      const item = items.find(item => item.id === id);
      const response = () => new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=' + item.asset_pointer.slice('sediment://'.length) }));
      if (id.endsWith('visible') || allowBackground) return response();
      return new Promise(resolve => releases.push(() => resolve(response())));
    } });
  await h.open();
  await until(() => h.status().thumbnailProgress.ready === 1, 'visible item should finish without waiting for blocked background items');
  assert.deepEqual(h.calls.images, ['file_visible']);
  assert.ok(releases.length >= 1 && releases.length <= 2, 'two background jobs may share the same original-image transfer');
  allowBackground = true;
  for (const release of releases) release();
  await until(() => h.status().thumbnailProgress.complete, 'remaining items must finish afterwards');
  await until(() => h.status().previewProgress.complete, 'large previews must also finish afterwards');
  assert.equal(h.status().thumbnailProgress.ready, 4);
});

test('첫 사용자 정보 응답이 늦게 도착해도 이미 검증한 캐시 작업을 취소하지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const pages = new Map([[null, { items: [one], next_cursor: 'tail' }], ['tail', { items: [two], next_cursor: null }]]);
  let releaseTail;
  const h = cacheWorkerHarness({ pages, request: cursor => cursor === null ? new Response(JSON.stringify(pages.get(cursor))) :
    new Promise(resolve => { releaseTail = () => resolve(new Response(JSON.stringify(pages.get(cursor)))); }) });
  await h.open();
  await h.window.fetch('https://chatgpt.com/backend-api/me');
  await until(() => h.status().identityReady && releaseTail, 'initial identity should be observed');
  assert.equal(h.status().scopeReady, true);
  releaseTail();
  await until(() => h.status().thumbnailProgress.complete, 'same-session work should remain alive');
  assert.equal(h.status().thumbnailProgress.ready, 2);
});

test('선택한 원본은 본문까지 완료된 응답을 반환하고 무응답은 시간 제한으로 종료한다', async () => {
  const result = await boundedImage(async () => new Response('original', { headers: { 'Content-Type': 'image/png' } }), 1000);
  assert.equal(result.headers.get('Content-Type'), 'image/png');
  assert.equal(await result.text(), 'original');
  let signal;
  await assert.rejects(boundedImage(value => { signal = value; return new Promise(() => {}); }, 5), { name: 'TimeoutError' });
  assert.equal(signal.aborted, true);
  await assert.rejects(boundedImage(async () => new Response(new ReadableStream({ start() {} })), 5), { name: 'TimeoutError' });
});

test('캐시 적중으로 대기 중인 원본 쿼리를 선택 시 완료하고 후속 요청은 우회한다', async () => {
  // Test-only access to the real closure; the installed script exposes no such controls.
  const { window } = loadRuntime({ fetch: async () => new Response('normal-native-request'), Element, innerHeight: 1000,
    expose: ['window.testAccess = { setScope, mountedMenus, thumbnailMemory, beforeReferenceSelection, waitForMenuImage, updateMenus };'] });
  const access = window.testAccess;
  access.setScope('scope');
  await new Promise(resolve => setImmediate(resolve));
  const row = new Element();
  const item = ref('selected');
  const menu = {
    isConnected: true, getBoundingClientRect: () => ({ top: 0, bottom: 300 }),
    querySelectorAll: () => [], contains: node => node === row,
  };
  access.mountedMenus.set(menu, { menu, rows: [row], filteredRows: [row], references: new Map([[row, item]]), rowsByFile: new Map([['file_selected', new Set([row])]]), status: {}, matched: 1 });
  const key = JSON.stringify(['scope', 'file_selected']);
  access.thumbnailMemory.set(key, { key, savedAt: Date.now(), dataUrl: 'data:image/webp;base64,YWJj' });
  let originalCalls = 0;
  const pending = access.waitForMenuImage('file_selected', undefined, async () => {
    originalCalls += 1;
    return new Response('full-original');
  }, 'scope');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(window.__referenceMenuFastStatus().waitingImages, 1);
  assert.equal(originalCalls, 0, 'preview cache hit should not download an original by itself');
  access.beforeReferenceSelection({ type: 'click', target: row });
  const original = await pending;
  assert.equal(await original.text(), 'full-original');
  assert.equal(window.__referenceMenuFastStatus().waitingImages, 0);
  const next = await window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_selected');
  assert.equal(await next.text(), 'normal-native-request', 'regeneration must bypass preview interception');

  const abandoned = access.waitForMenuImage('file_selected', undefined, () => new Promise(() => {}), 'scope');
  const cancelled = assert.rejects(abandoned, { name: 'AbortError' });
  menu.isConnected = false;
  access.updateMenus();
  await cancelled;
  assert.equal(window.__referenceMenuFastStatus().waitingImages, 0, 'unmounted menus must not leak pending requests without a signal');
});

test('개별 참조 확인은 HTTPS의 실제 파일 연결과 일치해야 한다', () => {
  const item = ref('one');
  assert.equal(thumbnailMatchesReference('https://chatgpt.com/backend-api/estuary/content?id=file_one&sig=temporary', item), true);
  assert.equal(thumbnailMatchesReference('https://files.oaiusercontent.com/file_one', item), true);
  assert.equal(thumbnailMatchesReference('https://cdn.example.test/file_one', item), false, 'untrusted external HTTPS host must be rejected');
  assert.equal(thumbnailMatchesReference('https://chatgpt.com/backend-api/estuary/content?id=file_other', item), false);
  assert.equal(thumbnailMatchesReference('http://chatgpt.com/file_one', item), false);
  assert.equal(thumbnailMatchesReference('javascript:file_one', item), false);
});

test('개별 조회는 기존 앱의 계정 요청 범위를 사용하고 메타데이터만 요청한다', async () => {
  const calls = [];
  const input = new Request('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', {
    credentials: 'include', headers: { 'ChatGPT-Account-ID': 'account', 'x-client-request-id': 'old-id' },
  });
  const api = referenceTransport(async (request, init) => { calls.push({ request, init }); return new Response('{}'); },
    input, undefined, 'https://chatgpt.com');
  const controller = new AbortController();
  await api.verify('AccountUserId_user~refimage_x', controller.signal);
  await api.download('file_x', controller.signal);
  await api.list('next-page', controller.signal);
  assert.equal(calls[0].request.url, 'https://chatgpt.com/backend-api/files/library/reference-images/AccountUserId_user~refimage_x/thumbnail_url');
  assert.equal(calls[0].init.headers.get('ChatGPT-Account-ID'), 'account');
  assert.equal(calls[0].init.headers.has('x-client-request-id'), false);
  assert.equal(calls[0].request.credentials, 'include');
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(calls[1].request.url, 'https://chatgpt.com/backend-api/files/download/file_x?download_intent=false&inline=true');
  assert.equal(calls[1].init.headers.get('ChatGPT-Account-ID'), 'account');
  assert.equal(calls[1].init.headers.has('x-client-request-id'), false);
  assert.equal(calls[1].request.credentials, 'include');
  assert.equal(calls[1].init.signal, controller.signal);
  assert.equal(new URL(calls[2].request.url).searchParams.get('cursor'), 'next-page');

  // Per Fetch spec, init.headers replaces input.headers instead of merging stale headers from input.
  const replacedCalls = [];
  const replacedApi = referenceTransport(async (request, init) => { replacedCalls.push({ request, init }); return new Response('{}'); },
    input, { headers: { 'X-Test': 'same-session' } }, 'https://chatgpt.com');
  await replacedApi.verify('AccountUserId_user~refimage_y', controller.signal);
  assert.equal(replacedCalls[0].init.headers.get('X-Test'), 'same-session');
  assert.equal(replacedCalls[0].init.headers.get('ChatGPT-Account-ID'), null);
});

function nativeFixture(onRecreate = async () => true) {
  const item = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const query = {
    queryKey: ['chatgpt-reference-images', 'account', 'native-account-user'],
    state: { data: undefined, fetchStatus: 'fetching', dataUpdatedAt: 0 },
    options: { placeholderData: [item, { ...ref('two'), id: 'AccountUserId_user~refimage_two' }] },
    promise: new Promise(() => {}),
  };
  const scope = { get() {}, query: {}, queryClient: {
    getQueryCache: () => ({ findAll: () => [query] }),
    setQueryData: (key, update, options) => {
      assert.equal(key, query.queryKey);
      query.state.data = typeof update === 'function' ? update(query.state.data) : update;
      query.state.dataUpdatedAt = options?.updatedAt ?? Date.now();
    },
  } };
  const owner = { memoizedProps: { cacheKey: 'native-account-user', items: [], onRecreate },
    updateQueue: { memoCache: { data: [[scope]] } } };
  const fiber = { key: item.id, return: owner };
  return { item, query, scope, owner, fiber };
}

test('현재 메뉴·계정의 정확한 React 참조 ID로만 빠른 선택을 연결한다', () => {
  const fixture = nativeFixture();
  const row = { __reactFiber$test: fixture.fiber };
  assert.equal(nativeSelection(row, 'account').reference.id, fixture.item.id);
  assert.equal(nativeSelection(row, 'other-account'), null);
  assert.equal(nativeSelection({}, 'account'), null);
  fixture.owner.memoizedProps.items = [{ reference_image_id: fixture.item.id }];
  assert.equal(nativeSelection(row, 'account'), null, 'used-reference edit must keep its native action');
});

test('검증한 선택 항목만 교체하며 나머지 목록과 원래 순서를 보존한다', () => {
  const old = [ref('one'), ref('two')];
  const changed = { ...ref('one'), entity_name: 'updated' };
  assert.deepEqual(mergeReference(undefined, old, changed).map(x => x.entity_name), ['updated', 'two']);
  assert.deepEqual(mergeReference([ref('three')], old, changed).map(x => x.id), ['three', 'one']);
  assert.equal(old[0].entity_name, 'one');
});

async function selectionHarness(verify) {
  class ClickableElement extends Element {
    nativeClicks = 0;
    click() { this.nativeClicks += 1; }
  }
  let submissions = 0;
  const fixture = nativeFixture(async item => {
    assert.equal(fixture.query.state.data.some(x => x.id === item.id && x.asset_pointer === item.asset_pointer), true);
    submissions += 1;
    return true;
  });
  const row = new ClickableElement();
  row.__reactFiber$test = fixture.fiber;
  const menu = { isConnected: true, contains: node => node === row, setAttribute() {}, removeAttribute() {}, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, bottom: 300 }) };
  const state = { menu, rows: [row], filteredRows: [row], references: new Map(), rowsByFile: new Map(), status: {}, matched: 1 };
  const { window } = loadRuntime({ fetch: async () => new Response('{}'), Element: ClickableElement, innerHeight: 1000,
    href: 'https://chatgpt.com/c/test',
    expose: ['window.testAccess = { setScope, mountedMenus, beforeReferenceSelection, setTransport:x=>activeTransport=x, setAccount:x=>activeAccount=x };'] });
  const access = window.testAccess;
  const scope = JSON.stringify(['AccountUserId_user', 'account']);
  access.setScope(scope); access.setAccount('account');
  await new Promise(resolve => setImmediate(resolve));
  const api = { verify, list: () => { throw new Error('must not wait for full list'); } };
  access.setTransport({ scope, api });
  access.mountedMenus.set(menu, state);
  const click = () => access.beforeReferenceSelection({ type: 'click', button: 0, target: row, preventDefault() {}, stopImmediatePropagation() {} });
  return { ...fixture, window, access, row, state, click, api, submissions: () => submissions };
}

async function waitForSelection(window) {
  const deadline = Date.now() + 1000;
  while (window.__referenceMenuFastStatus().fastSelectionPending) {
    assert.ok(Date.now() < deadline, 'single-reference operation did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('전체 목록 Promise가 끝나지 않아도 선택 한 건 확인 후 기존 생성 함수에 한 번 전달한다', async () => {
  let checks = 0;
  const h = await selectionHarness(async () => {
    checks += 1;
    return new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_one' }));
  });
  h.click(); h.click();
  await waitForSelection(h.window);
  assert.equal(checks, 1);
  assert.equal(h.submissions(), 1, h.state.notice);
  assert.equal(h.query.state.fetchStatus, 'fetching', 'background refresh must remain in progress');
  assert.equal(h.query.state.dataUpdatedAt, 0, 'placeholder is not a newly verified full catalog');
  assert.equal(h.window.__referenceMenuFastStatus().fastSelections, 1);
});

test('단일 참조가 없거나 파일 연결이 달라지면 직접 재생성하지 않는다', async () => {
  const missing = await selectionHarness(async () => new Response('{}', { status: 404 }));
  missing.click();
  await waitForSelection(missing.window);
  assert.equal(missing.submissions(), 0);
  assert.equal(missing.window.__referenceMenuFastStatus().fastSelectionPending, false);
  const changed = await selectionHarness(async () => new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_other' })));
  changed.click();
  await waitForSelection(changed.window);
  assert.equal(changed.submissions(), 0);
  assert.equal(changed.row.nativeClicks, 1, changed.state.notice);
});

test('참조 확인 도중 계정을 바꾸면 원래 계정의 생성 요청을 보내지 않는다', async () => {
  let release;
  const h = await selectionHarness(() => new Promise(resolve => { release = resolve; }));
  h.click();
  await new Promise(resolve => setImmediate(resolve));
  h.access.setScope(JSON.stringify(['AccountUserId_other', 'other-account']));
  release(new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_one' })));
  await waitForSelection(h.window);
  assert.equal(h.submissions(), 0);
  assert.equal(h.query.state.data, undefined);
  assert.equal(h.window.__referenceMenuFastStatus().fastSelectionPending, false);
});

test('메뉴 종료로 기존 전체 조회가 취소돼도 별도로 목록을 채우고 생성은 재전송하지 않는다', async () => {
  const h = await selectionHarness(async () => new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_one' })));
  let cancelRefresh;
  h.query.promise = new Promise((_, reject) => { cancelRefresh = reject; });
  const cursors = [];
  h.api.list = async cursor => {
    cursors.push(cursor);
    return new Response(JSON.stringify({ items: [cursor === null ? h.item : h.query.options.placeholderData[1]], next_cursor: cursor === null ? 'tail' : null }));
  };
  h.click();
  await waitForSelection(h.window);
  assert.equal(cursors.length, 0, 'do not duplicate the active native refresh');
  h.query.state.fetchStatus = 'idle';
  cancelRefresh(new DOMException('Menu closed', 'AbortError'));
  const deadline = Date.now() + 1000;
  while (h.window.__referenceMenuFastStatus().catalogItems !== 2 || h.window.__referenceMenuFastStatus().backgroundCatalogRefreshes) {
    assert.ok(Date.now() < deadline, 'background catalog did not finish');
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(cursors, [null, 'tail']);
  assert.equal(h.submissions(), 1);
  assert.equal(h.query.state.data.length, 2);
});

test('채팅 ID는 저장된 채팅 경로에서만 인식하고 이름·검색 문자열은 키로 쓰지 않는다', () => {
  assert.equal(chatIdFor('https://chatgpt.com/c/chat-123'), 'chat-123');
  assert.equal(chatIdFor('https://chatgpt.com/g/g-sample/c/chat-123?model=x'), 'chat-123');
  for (const path of ['/', '/g/g-sample', '/?next=/c/fake', '/c/a/extra']) assert.equal(chatIdFor('https://chatgpt.com' + path), null);
});

test('채팅별 시작 상태만 재개하며 이동·수동 중지·저장 실패를 구분한다', async () => {
  const storage = stateStorage(), starts = [], cancelled = [];
  const create = () => new ChatCacheSession({ storage, start: (context, signal) => starts.push(signal), cancel: () => cancelled.push(true) });
  const session = create(); session.route('https://chatgpt.com/c/one'); session.credentials({key:'current-auth'});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(starts.length, 0);
  session.begin(); await new Promise(resolve => setImmediate(resolve)); assert.equal(starts.length, 1);
  session.route('https://chatgpt.com/c/two'); assert.equal(starts[0].aborted, true); assert.equal(session.enabled, false);
  session.route('https://chatgpt.com/c/one'); await new Promise(resolve => setImmediate(resolve)); assert.equal(starts.length, 2);
  session.stop(); assert.equal(starts[1].aborted, true);
  const reload = create(); reload.route('https://chatgpt.com/c/one'); reload.credentials({key:'new-auth'});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(starts.length, 2, 'saved stop must survive reload');
  assert.equal(storage.getItem(CHAT_CACHE_PREFIX+'one'),null);
  assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)), []);
  assert.equal([...storage.values.values()].some(value => value.includes('current-auth')), false, 'no credentials persisted');
  const blocked = new ChatCacheSession({storage:{getItem(){throw Error('blocked')},setItem(){throw Error('blocked')}},start(){},cancel(){}});
  blocked.route('https://chatgpt.com/c/one'); blocked.credentials({key:'ok'}); blocked.begin(); blocked.stop();
  assert.equal(blocked.storageError, true); assert.equal(blocked.enabled, false); assert.equal(blocked.running, false);
});

test('인증을 기다리는 시작 요청도 중지할 수 있고 다른 탭의 중지·삭제 상태를 따른다', async () => {
  const storage=stateStorage(), starts=[];
  const s=new ChatCacheSession({storage,start:(c,signal)=>starts.push(signal),cancel(){}});
  s.route('https://chatgpt.com/c/one');s.begin();assert.equal(s.running,false);s.stop();
  s.credentials({key:'auth'});await new Promise(resolve=>setImmediate(resolve));assert.equal(starts.length,0);
  s.begin();await new Promise(resolve=>setImmediate(resolve));
  storage.setItem(CHAT_CACHE_RECENT_KEY,'[]');s.external('unrelated');
  assert.equal(s.running,true);s.external(CHAT_CACHE_RECENT_KEY);assert.equal(s.running,false);assert.equal(starts[0].aborted,true);
  s.begin();await new Promise(resolve=>setImmediate(resolve));s.deleted('other');assert.equal(s.running,true);
  s.deleted('one');assert.equal(s.running,false);assert.equal(s.read('one'),false);
});

test('삭제 요청만 식별하며 이름 변경·보관·요청 본문 소비와 구분한다', async () => {
  const url=new URL('https://chatgpt.com/backend-api/conversation/chat-1');
  assert.equal(await deletedChatId(url,'PATCH',url.href,{body:JSON.stringify({is_visible:false})}),'chat-1');
  assert.equal(await deletedChatId(url,'DELETE',url.href),'chat-1');
  for(const body of [{title:'new'},{is_archived:true},{is_visible:true}]) assert.equal(await deletedChatId(url,'PATCH',url.href,{body:JSON.stringify(body)}),null);
  const request=new Request(url,{method:'PATCH',body:JSON.stringify({is_visible:false})});
  assert.equal(await deletedChatId(url,'PATCH',request),'chat-1');assert.equal(request.bodyUsed,false);
});

test('실제 실행은 시작 버튼 의도 전에는 캐싱하지 않고 새 실행은 목록을 열지 않아도 디스크 캐시부터 재개한다',async()=>{
  const items=['one','two'].map(name=>({...ref(name),id:`AccountUserId_user~refimage_${name}`}));
  const pages=new Map([[null,{items,next_cursor:null}]]),database=mockDatabase(),chatStorage=stateStorage();
  const h=cacheWorkerHarness({pages,database,chatStorage,managed:true});await h.login();
  await until(()=>h.status().identityReady,'identity unavailable');assert.equal(h.calls.metadata.length,0);
  await h.open();assert.equal(h.calls.metadata.length,1);assert.equal(h.calls.images.length,0,'viewing a menu must not opt into caching');
  h.session.begin();await until(()=>h.status().previewProgress.complete&&h.status().thumbnailProgress.complete,'explicit start did not cache');
  assert.equal(h.calls.images.length,2);h.event('pagehide');assert.equal(h.status().cacheChat.running,false);
  const reload=cacheWorkerHarness({pages,database,chatStorage,managed:true});await reload.login();
  await until(()=>reload.status().previewProgress.complete&&reload.status().thumbnailProgress.complete,'reload did not auto-resume');
  assert.equal(reload.calls.images.length,0,'valid cached files must be skipped');assert.equal(reload.calls.metadata.length,0,'fresh persisted catalog must also skip network refresh');
  reload.session.stop();
  const paused=cacheWorkerHarness({pages,database,chatStorage,managed:true});await paused.login();
  await new Promise(resolve=>setImmediate(resolve));assert.equal(paused.calls.metadata.length,0);assert.equal(paused.calls.images.length,0);
  h.cache.accessWrites.clear();reload.cache.accessWrites.clear();paused.cache.accessWrites.clear();
});

test('다른 채팅은 자동 실행하지 않으며 History 이동은 진행 중 목록·큰/작은 원본 요청을 취소한다',async()=>{
  const one={...ref('one'),id:'AccountUserId_user~refimage_one'},two={...ref('two'),id:'AccountUserId_user~refimage_two'};
  const pages=new Map([[null,{items:[one],next_cursor:'tail'}],['tail',{items:[two],next_cursor:null}]]);
  const held=[];let tailSignal;
  const h=cacheWorkerHarness({pages,managed:true,request:(cursor,signal)=>{
    if(cursor===null)return new Response(JSON.stringify(pages.get(null)));
    tailSignal=signal;return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')),{once:true}));
  },image:(file,signal)=>new Promise((resolve,reject)=>{held.push(signal);signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')),{once:true});})});
  await h.login();h.session.begin();await until(()=>tailSignal&&held.length,'background requests did not start');
  h.navigate('/c/other');assert.equal(tailSignal.aborted,true);assert.equal(held.every(signal=>signal.aborted),true);
  assert.equal(h.status().cacheChat.enabled,false);assert.equal(h.status().scopeReady,false);
  const before=h.calls.metadata.length;await new Promise(resolve=>setImmediate(resolve));assert.equal(h.calls.metadata.length,before);
  assert.equal(JSON.parse(h.chatStorage.getItem(CHAT_CACHE_RECENT_KEY)).includes('test'),true,'leaving retains the source chat resume flag');
  h.navigate('/');assert.equal(h.status().cacheChat.available,false);h.cache.accessWrites.clear();
});

test('초기 첫 페이지 확인 중에도 중지 즉시 취소하고 성공한 채팅 삭제만 영구 중지한다',async()=>{
  const pages=new Map([[null,{items:[],next_cursor:null}]]);
  for(const mutationStatus of [200,403]){
    let rootSignal;
    const h=cacheWorkerHarness({pages,managed:true,mutationStatus,request:(cursor,signal)=>{
      rootSignal=signal;return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')),{once:true}));
    }});
    await h.login();h.session.begin();await until(()=>rootSignal,'bootstrap did not start');
    await h.window.fetch('https://chatgpt.com/backend-api/conversation/test',{method:'PATCH',body:JSON.stringify({is_visible:false})});
    assert.equal(rootSignal.aborted,mutationStatus===200);assert.equal(h.session.enabled,mutationStatus!==200);
    if(mutationStatus!==200)h.session.stop();assert.equal(rootSignal.aborted,true);
    await new Promise(resolve=>setImmediate(resolve));assert.equal(h.status().catalogFetchFailed,false,'intentional cancellation is not a fetch failure');
  }
});

test('다른 채팅·새 채팅에서는 같은 사용자로 로그인해도 이전 실행 상태를 가져오지 않는다',async()=>{
  const pages=new Map([[null,{items:[],next_cursor:null}]]),chatStorage=stateStorage(new Map([[CHAT_CACHE_PREFIX+'test',JSON.stringify({enabled:true})]]));
  for(const href of ['https://chatgpt.com/c/other','https://chatgpt.com/']){
    const h=cacheWorkerHarness({pages,chatStorage,managed:true,href});await h.login();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.calls.metadata.length,0);assert.equal(h.session.enabled,false);
  }
});

test('페이지 종료 뒤 늦은 인증 응답은 재시작하지 않고 BFCache 복귀 시에만 재개한다',async()=>{
  const h=cacheWorkerHarness({managed:true,pages:new Map([[null,{items:[],next_cursor:null}]])});
  h.session.begin();h.event('pagehide');await h.login();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.calls.metadata.length,0);h.event('pageshow');await until(()=>h.calls.metadata.length===1,'page restore did not resume');
  h.session.stop();
});

test('떠나 있는 채팅을 다른 탭에서 중지하면 돌아와도 이전 시작 상태가 되살아나지 않는다',async()=>{
  const storage=stateStorage(),starts=[];
  const s=new ChatCacheSession({storage,start:()=>starts.push(true),cancel(){}});
  s.route('https://chatgpt.com/c/one');s.credentials({key:'auth'});s.begin();await new Promise(resolve=>setImmediate(resolve));
  s.route('https://chatgpt.com/c/two');storage.setItem(CHAT_CACHE_RECENT_KEY,'[]');s.external(CHAT_CACHE_RECENT_KEY);
  s.route('https://chatgpt.com/c/one');await new Promise(resolve=>setImmediate(resolve));assert.equal(starts.length,1);assert.equal(s.enabled,false);
});

test('현재 채팅 조회가 삭제됨을 반환하면 자동 재개 의도를 중지로 저장한다',async()=>{
  const h=cacheWorkerHarness({managed:true,mutationStatus:404,pages:new Map([[null,{items:[],next_cursor:null}]])});
  await h.login();h.session.begin();await until(()=>h.calls.metadata.length>0,'startup missing');
  await h.window.fetch('https://chatgpt.com/backend-api/conversation/test');
  assert.equal(h.session.enabled,false);assert.equal(h.session.running,false);
  assert.equal(h.chatStorage.getItem(CHAT_CACHE_PREFIX+'test'),null);
  assert.equal(JSON.parse(h.chatStorage.getItem(CHAT_CACHE_RECENT_KEY)).includes('test'),false);
});


test('시작 버튼 없이 참조 목록 열기로 그 채팅만 시작하고 새 실행은 자동 재개한다', async () => {
  const item={...ref('one'),id:'AccountUserId_user~refimage_one'};
  const pages=new Map([[null,{items:[item],next_cursor:null}]]),database=mockDatabase(),chatStorage=stateStorage();
  const h=cacheWorkerHarness({managed:true,pages,database,chatStorage});await h.login();
  assert.equal(h.calls.metadata.length,0);h.catalog.refreshOnOpen();
  await until(()=>h.status().thumbnailProgress.complete&&h.status().previewProgress.complete,'opening did not start both caches');
  assert.equal(h.session.enabled,true);h.event('pagehide');
  const reload=cacheWorkerHarness({managed:true,pages,database,chatStorage});await reload.login();
  await until(()=>reload.status().thumbnailProgress.complete&&reload.status().previewProgress.complete,'reload did not resume');
  assert.equal(reload.calls.images.length,0);reload.navigate('/c/other');
  assert.equal(reload.session.running,false);assert.equal(reload.session.enabled,false);
  reload.catalog.refreshOnOpen();await until(()=>reload.session.running,'opening the new chat did not start its own work');
  reload.session.stop();h.cache.accessWrites.clear();reload.cache.accessWrites.clear();
});

test('참조 목록을 연 최신 채팅 5개만 저장하고 다시 연 항목은 중복 없이 맨 앞으로 옮긴다',()=>{
  const storage=stateStorage(),s=new ChatCacheSession({storage,start(){},cancel(){}});
  for(const id of ['a','b','c','d','e','f']){s.route('https://chatgpt.com/c/'+id);s.begin()}
  assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['f','e','d','c','b']);
  assert.equal(s.read('a'),false);s.route('https://chatgpt.com/c/c');s.begin();
  assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['c','f','e','d','b']);
  s.route('https://chatgpt.com/c/b');
  assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['c','f','e','d','b'],'visiting without opening the reference menu must not change recency');
  assert.deepEqual([...storage.values.keys()],[CHAT_CACHE_RECENT_KEY],'do not accumulate per-chat flags');
});

test('기존 등록의 시간 기록이 없으면 현재 채팅을 우선해 5개로 이전하고 이전 키는 정리한다',()=>{
  const values=new Map();for(let i=1;i<=7;i++)values.set(CHAT_CACHE_PREFIX+'old-'+i,JSON.stringify({enabled:true}));
  values.set(CHAT_CACHE_PREFIX+'stopped',JSON.stringify({enabled:false}));values.set(CHAT_CACHE_PREFIX+'broken','invalid-json');values.set('unrelated','keep');
  const s=new ChatCacheSession({storage:stateStorage(values),start(){},cancel(){}});s.route('https://chatgpt.com/c/old-1');
  assert.deepEqual(s.recent(),['old-1','old-7','old-6','old-5','old-4']);assert.equal(s.enabled,true);
  assert.equal([...values.keys()].some(key=>key.startsWith(CHAT_CACHE_PREFIX)),false);assert.equal(values.get('unrelated'),'keep');
});

test('다른 탭에서 여섯 번째 채팅을 등록하면 밀려난 채팅의 진행 중 작업도 중단한다',async()=>{
  const storage=stateStorage(),started=[];
  const one=new ChatCacheSession({storage,start:(context,signal)=>started.push(signal),cancel(){}});
  one.route('https://chatgpt.com/c/a');one.credentials({key:'auth'});one.begin();await new Promise(resolve=>setImmediate(resolve));
  const two=new ChatCacheSession({storage,start(){},cancel(){}});
  for(const id of ['b','c','d','e','f']){two.route('https://chatgpt.com/c/'+id);two.begin()}
  one.external(CHAT_CACHE_RECENT_KEY);assert.equal(one.enabled,false);assert.equal(one.running,false);assert.equal(started[0].aborted,true);
  assert.deepEqual(one.recent(),['f','e','d','c','b']);
});

test('최신 5개에서 빠진 채팅은 새로고침해도 재개하지 않고 남은 채팅만 재개한다',async()=>{
  const storage=stateStorage(new Map([[CHAT_CACHE_RECENT_KEY,JSON.stringify(['f','e','d','c','b'])]])),pages=new Map([[null,{items:[],next_cursor:null}]]);
  const removed=cacheWorkerHarness({managed:true,chatStorage:storage,pages,href:'https://chatgpt.com/c/a'});await removed.login();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(removed.calls.metadata.length,0);assert.equal(removed.session.enabled,false);
  const kept=cacheWorkerHarness({managed:true,chatStorage:storage,pages,href:'https://chatgpt.com/c/b'});await kept.login();
  await until(()=>kept.status().thumbnailProgress.complete,'retained chat did not resume');assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['f','e','d','c','b']);
  kept.session.stop();assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['f','e','d','c']);
});

test('자동 재개는 등록 순서를 바꾸지 않고 실제 목록 재열기만 최근 순서를 갱신한다',async()=>{
  const storage=stateStorage(new Map([[CHAT_CACHE_RECENT_KEY,JSON.stringify(['a','b','c','d','test'])]]));
  const h=cacheWorkerHarness({managed:true,chatStorage:storage,pages:new Map([[null,{items:[],next_cursor:null}]])});await h.login();
  await until(()=>h.status().thumbnailProgress.complete,'resume did not finish');assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['a','b','c','d','test']);
  h.catalog.refreshOnOpen();assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['test','a','b','c','d']);h.session.stop();
});

test('등록 목록의 중복·잘못된 ID·초과 항목은 정리하고 삭제 감지 때는 목록에서 제거한다',()=>{
  const storage=stateStorage(new Map([[CHAT_CACHE_RECENT_KEY,JSON.stringify(['a','a','bad/id',null,'b','c','d','e','f'])]]));
  const s=new ChatCacheSession({storage,start(){},cancel(){}});s.route('https://chatgpt.com/c/a');
  assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['a','b','c','d','e']);s.deleted('c');
  assert.deepEqual(JSON.parse(storage.getItem(CHAT_CACHE_RECENT_KEY)),['a','b','d','e']);assert.equal(storage.values.size,1);
});

test('저장 실패 뒤 목록을 다시 등록해도 이미 완료한 큰 미리보기를 실패로 바꾸지 않는다',async()=>{
  const h=previewLoaderHarness({load:async()=>new Response('image',{headers:{'Content-Type':'image/png'}})});
  const one=ref('one'),items=[one,ref('two'),ref('three')];
  h.register([one]);h.loader.finish('scope-a',[one]);await until(()=>h.loader.inventory.summary().complete,'first preview not committed');
  const put=h.cache.storage.put.bind(h.cache.storage);
  h.cache.storage.put=(store,record)=>record.key===h.key('two')?Promise.reject(new DOMException('Quota','QuotaExceededError')):put(store,record);
  h.register(items);h.loader.finish('scope-a',items);await until(()=>h.loader.paused&&h.loader.tasks.size===0,'write error did not pause');
  h.register(items);h.loader.finish('scope-a',items);
  const progress=h.loader.inventory.summary();assert.equal(progress.ready,1);assert.equal(progress.failed,1);assert.equal(progress.pending,1);
  assert.equal(h.database.stores.get('previews').has(h.key('one')),true);assert.ok(await h.cache.get(h.key('one')));
  assert.equal(h.loader.inventory.summary().ready,1);h.loader.reset();h.cache.clear();
});

test('캐시 읽기 실패는 미확인 항목을 전부 실패로 만들지 않고 디스크 확인·목록 갱신 뒤 복구한다',async()=>{
  let loads=0;const h=previewLoaderHarness({load:async()=>{loads++;return new Response('image',{headers:{'Content-Type':'image/png'}})}});
  const items=['one','two','three'].map(ref);
  for(const item of items){const result=await h.cache.store(h.key(item.id),new Blob(['cached'],{type:'image/png'}));await result.committed;}
  const get=h.cache.storage.get.bind(h.cache.storage);let blocked=true;
  h.cache.storage.get=(store,key)=>blocked?Promise.reject(new DOMException('Busy','TimeoutError')):get(store,key);
  h.register(items);h.loader.finish('scope-a',items);await until(()=>h.loader.paused&&h.loader.tasks.size===0,'read failure did not pause');
  assert.equal(h.loader.inventory.summary().failed,0);assert.equal(h.loader.inventory.summary().pending,3);assert.equal(loads,0);
  blocked=false;assert.ok(await h.cache.get(h.key('one')));assert.equal(h.loader.inventory.summary().ready,1);
  h.register(items);assert.equal(h.loader.inventory.summary().ready,1,'re-registration must preserve the confirmed disk hit');
  h.loader.finish('scope-a',items);await until(()=>h.loader.inventory.summary().complete,'refresh did not recover cached records');
  assert.equal(h.loader.paused,null);assert.equal(h.loader.inventory.summary().failed,0);assert.equal(loads,0,'no cached file should be redownloaded');
  h.loader.reset();h.cache.clear();
});

test('캐시 정리 실패는 이미 성공한 이미지 저장 커밋과 완료 알림을 실패로 바꾸지 않는다',async()=>{
  const h=diskPreviewHarness(),confirmed=[];h.cache.onReady=record=>confirmed.push(record.key);
  let cleanups=0;h.cache.prune=async()=>{cleanups++;throw new Error('cleanup failed')};
  const key=h.key('one'),result=await h.cache.store(key,new Blob(['image'],{type:'image/png'}));
  assert.equal(await result.committed,true);assert.equal(cleanups,1);assert.equal(h.database.stores.get('previews').has(key),true);
  assert.deepEqual(confirmed,[key]);h.cache.clear();
});

test('일시중단 중 디스크에서 확인한 큰 미리보기는 실패 집계에서 완료로 옮긴다',async()=>{
  const h=previewLoaderHarness({load:async()=>new Response('{}',{status:403})}),item=ref('one');
  h.register([item]);h.loader.finish('scope-a',[item]);await until(()=>h.loader.inventory.summary().failed===1&&h.loader.tasks.size===0,'image error not reported');
  const key=h.key('one');const result=await h.cache.store(key,new Blob(['recovered'],{type:'image/png'}));await result.committed;
  assert.equal(h.loader.inventory.summary().ready,1);assert.equal(h.loader.inventory.summary().failed,0);
  h.loader.inventory.mark(JSON.stringify(['',item.id,item.asset_pointer,item.thumbnail_asset_pointer]),'failed');
  h.loader.paused=Object.assign(new Error('old read failure'),{cacheStorageFailure:true,cacheStorageOperation:'read'});
  assert.ok(await h.cache.get(key));assert.equal(h.loader.inventory.summary().ready,1);assert.equal(h.loader.inventory.summary().failed,0);
  h.loader.reset();h.cache.clear();
});

test('마지막 전체 목록 갱신 성공 후 30분 이내에는 메뉴·fetch 재열기 모두 자동 조회를 생략한다',async()=>{
  const one={...ref('one'),id:'AccountUserId_user~refimage_one'};
  const h=await cachedAccountHarness({cached:[one],ageMinutes:29});
  const record=h.database.stores.get('catalogs').get(h.key),savedAt=record.savedAt;
  await h.open();h.catalog.refreshOnOpen();h.catalog.refreshOnOpen();await h.open();
  await until(()=>h.status().thumbnailProgress.complete&&h.status().previewProgress.complete,'image caching did not proceed');
  assert.equal(h.calls.metadata.length,0);assert.equal(h.catalog.records.get(h.key).savedAt,savedAt,'serving a cache must not extend the refresh clock');
  assert.equal(h.status().backgroundCatalogRefreshes,0);h.cache.accessWrites.clear();
});

test('30분이 지나면 캐시부터 반환하고 갱신을 한 번 공유하며 성공 시점부터 다시 30분을 센다',async()=>{
  const one={...ref('one'),id:'AccountUserId_user~refimage_one'};let release;
  const h=await cachedAccountHarness({cached:[one],ageMinutes:30,request:()=>new Promise(resolve=>{release=()=>resolve(new Response(JSON.stringify({items:[one],next_cursor:null})))} )});
  const savedAt=h.database.stores.get('catalogs').get(h.key).savedAt;
  assert.equal((await(await h.open()).json()).items.length,1);await until(()=>release,'due refresh missing');
  h.catalog.refreshOnOpen();await h.open();assert.equal(h.calls.metadata.length,1);assert.equal(h.catalog.records.get(h.key).savedAt,savedAt);
  release();await until(()=>!h.status().backgroundCatalogRefreshes,'refresh did not finish');
  assert.ok(h.catalog.records.get(h.key).savedAt>savedAt);h.catalog.refreshOnOpen();await h.open();assert.equal(h.calls.metadata.length,1);
  h.cache.accessWrites.clear();
});

test('갱신 실패는 마지막 성공 시각을 바꾸지 않아 다음 열기에서 다시 시도한다',async()=>{
  const one={...ref('one'),id:'AccountUserId_user~refimage_one'};
  const h=await cachedAccountHarness({cached:[one],ageMinutes:31,request:async()=>new Response('{}',{status:403})});
  const savedAt=h.database.stores.get('catalogs').get(h.key).savedAt;
  await h.open();await until(()=>h.status().catalogFetchFailed,'refresh error missing');assert.equal(h.catalog.records.get(h.key).savedAt,savedAt);
  await h.open();await until(()=>h.calls.metadata.length===2&&!h.status().backgroundCatalogRefreshes,'failed refresh was incorrectly throttled');
  assert.equal(h.catalog.records.get(h.key).savedAt,savedAt);h.cache.accessWrites.clear();
});

test('수동 새로고침 아이콘은 30분 이내에도 즉시 서버 목록을 다시 받는다',async()=>{
  const one={...ref('one'),id:'AccountUserId_user~refimage_one'};const h=await cachedAccountHarness({cached:[one],ageMinutes:1});
  await h.open();assert.equal(h.calls.metadata.length,0);
  const state={status:{},input:{value:''}};const session=h.menuController.refreshList(state);assert.ok(session);
  await until(()=>h.calls.metadata.length===1&&!h.status().backgroundCatalogRefreshes,'manual refresh was blocked by interval');
  assert.equal(h.status().catalogFetchFailed,false);h.cache.accessWrites.clear();
});

test('30분 이내 새 탭의 캐시 재사용은 전체 목록을 받지 않고 빠진 이미지 캐싱만 재개한다',async()=>{
  const one={...ref('one'),id:'AccountUserId_user~refimage_one'},h=await cachedAccountHarness({cached:[one],ageMinutes:5});
  const tab=cacheWorkerHarness({database:h.database,pages:new Map([[null,{items:[one],next_cursor:null}]])});await tab.login();
  await until(()=>tab.status().identityReady,'current user not confirmed');await tab.open();
  await until(()=>tab.status().thumbnailProgress.complete&&tab.status().previewProgress.complete,'missing images did not cache');
  assert.equal(tab.calls.metadata.length,0);assert.equal(tab.calls.images.length,1,'image work stays independent of catalog refresh');
  h.cache.accessWrites.clear();tab.cache.accessWrites.clear();
});


test('작은/큰 캐시는 성공·실패·전체를 같은 묶음에 넣고 별도 실패 수를 표시하지 않는다',()=>{
  const progress={total:null,discovered:10,ready:6,failed:2,pending:2};
  const model=referenceStatus({progress,locale:'ko',previewProgress:{...progress,total:10,ready:7,failed:0,pending:3}});
  const small=model.tokens.find(token=>token.icon==='database'),large=model.tokens.find(token=>token.icon==='image');
  assert.equal(small.value,'6/2/?');assert.equal(large.value,'7/0/10');
  assert.deepEqual(small.parts.map(part=>part.kind),['success','failure','total']);
  assert.deepEqual(large.parts.map(part=>part.value),['7','0','10']);
  assert.equal(model.tokens.some(token=>token.icon==='error'&&token.value!==undefined),false);
  assert.match(model.detail,/썸네일 캐시 성공\/실패\/전체 6\/2\/\?/);
});

test('완료한 작은·큰 캐시는 전체 수만 표시하고 실패·대기가 생기면 세 수치로 복귀한다', () => {
  const done = { total: 120, discovered: 120, ready: 120, failed: 0, pending: 0 };
  const counter = (model, icon) => model.tokens.find(token => token.icon === icon);
  const complete = referenceStatus({ progress: done, previewProgress: done, locale: 'en' });
  for (const icon of ['database', 'image']) {
    const token = counter(complete, icon);
    assert.equal(token.value, '120');
    assert.deepEqual(token.parts, [{ kind: 'total', value: '120' }]);
    assert.match(token.label, /complete/i);
    assert.doesNotMatch(token.label, /success\/failure\/total/);
  }
  const failure = { ...done, ready: 119, failed: 1 };
  const independent = referenceStatus({ progress: done, previewProgress: failure });
  assert.equal(counter(independent, 'database').value, '120');
  assert.equal(counter(independent, 'image').value, '119/1/120');
  const pending = referenceStatus({ progress: { ...done, ready: 119, pending: 1 }, previewProgress: done });
  assert.equal(counter(pending, 'database').value, '119/0/120');
  assert.equal(counter(pending, 'image').value, '120');
  const recovered = referenceStatus({ progress: done, previewProgress: done });
  assert.equal(counter(recovered, 'image').value, '120');
});

test('전체 미확정·불일치 상태는 완료로 줄이지 않고 확정된 빈 캐시는 0으로 표시한다', () => {
  const done = { total: 120, discovered: 120, ready: 120, failed: 0, pending: 0 };
  for (const changed of [{ total: null }, { discovered: 121 }, { pending: 1 }, { failed: 1 }]) {
    const token = referenceStatus({ progress: { ...done, ...changed } }).tokens.find(token => token.icon === 'database');
    assert.equal(token.parts.length, 3, JSON.stringify(changed));
    assert.equal(token.value.split('/').length, 3);
  }
  const empty = { total: 0, discovered: 0, ready: 0, failed: 0, pending: 0 };
  const model = referenceStatus({ progress: empty, previewProgress: empty });
  assert.equal(model.tokens.find(token => token.icon === 'database').value, '0');
  assert.equal(model.tokens.find(token => token.icon === 'image').value, '0');
});

test('완료 수치가 축약되어도 캐시 중단·저장소 오류와 갱신 표시는 유지한다', () => {
  const done = { total: 5, discovered: 5, ready: 5, failed: 0, pending: 0 };
  const model = referenceStatus({ progress: done, previewProgress: done, previewPaused: true,
    previewCaching: true, refreshing: true, storageWriteFailed: true });
  const preview = model.tokens.find(token => token.icon === 'image');
  assert.equal(preview.value, '5');
  assert.equal(preview.error, true);
  assert.equal(preview.busy, false);
  assert.equal(model.tokens.find(token => token.icon === 'refresh').busy, true);
  assert.equal(model.tokens.find(token => token.icon === 'save').error, true);
});

test('UI 언어는 지역·문자 변형을 해석하고 지원하지 않는 언어는 영어로 돌아간다', () => {
  for (const [input, expected] of [
    ['en-US', 'en'], ['ko_KR', 'ko'], ['ja-JP', 'ja'], ['es-419', 'es'], ['fr-CA', 'fr'],
    ['de-DE', 'de'], ['pt', 'pt-BR'], ['pt-PT', 'pt-BR'], ['ru-RU', 'ru'],
    ['zh', 'zh-CN'], ['zh-SG', 'zh-CN'], ['zh-Hans', 'zh-CN'], ['zh-Hans-CN', 'zh-CN'],
    ['zh-Hant', 'zh-TW'], ['zh-Hant-HK', 'zh-TW'], ['zh-HK', 'zh-TW'], ['zh-MO', 'zh-TW'],
    ['zh-TW', 'zh-TW'], ['unsupported', 'en'], ['', 'en'],
  ]) assert.equal(resolveUiLocale(input), expected, input);
  assert.equal(resolveUiLocale(['unsupported', 'de-AT', 'ko']), 'de');
  assert.equal(resolveUiLocale([]), 'en');
});

test('페이지 UI 언어가 브라우저 언어보다 우선하고 언어 변경을 다시 읽는다', t => {
  const original = new Map(['document', 'navigator'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const root = { lang: 'ja' };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: root } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { languages: ['de-DE', 'ko'], language: 'ko' } });
  assert.equal(uiLocale(), 'ja');
  root.lang = 'fr-CA';
  assert.equal(uiLocale(), 'fr');
  root.lang = 'unsupported';
  assert.equal(uiLocale(), 'en', 'an unsupported page language must not switch to another browser preference');
  root.lang = '';
  assert.equal(uiLocale(), 'de');
  delete globalThis.document;
  assert.equal(uiLocale(), 'de');
  delete globalThis.navigator;
  assert.equal(uiLocale(), 'en');
});

test('10개 UI 번역의 키와 매개변수가 일치하고 숫자 0·알 수 없는 언어도 처리한다', () => {
  const locales = ['de', 'en', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'ru', 'zh-CN', 'zh-TW'];
  assert.deepEqual(Object.keys(UI_MESSAGES).sort(), locales);
  const keys = Object.keys(UI_MESSAGES.en).sort();
  assert.equal(keys.length, 40);
  const placeholders = text => [...text.matchAll(/\{([^}]+)\}/g)].map(match => match[1]).sort();
  for (const locale of locales) {
    assert.deepEqual(Object.keys(UI_MESSAGES[locale]).sort(), keys, locale);
    for (const key of keys) {
      const text = UI_MESSAGES[locale][key];
      assert.equal(typeof text, 'string', `${locale}/${key}`);
      assert.ok(text.trim(), `${locale}/${key}`);
      assert.deepEqual(placeholders(text), placeholders(UI_MESSAGES.en[key]), `${locale}/${key}`);
      assert.doesNotMatch(translateUi(key, { count: 0, label: 'CACHE' }, locale), /\{(?:count|label)\}/);
    }
  }
  assert.equal(translateUi('pending', { count: 0 }, 'en'), 'Pending: 0');
  assert.equal(translateUi('searchLabel', {}, 'unsupported'), 'Search reference names');
  assert.equal(translateUi('unknownMessage', {}, 'fr'), 'unknownMessage');
});

test('집계 도움말·접근성 문구·새로고침 동작 안내와 숫자는 선택한 언어를 따른다', () => {
  const progress = { total: 1234, discovered: 1234, ready: 1200, failed: 0, pending: 34 };
  const busy = { complete: false, failed: false, controller: new AbortController() };
  for (const locale of Object.keys(UI_MESSAGES)) {
    const model = referenceStatus({ progress, locale, caching: true, query: 'ref', matched: 1 });
    assert.equal(model.tokens.find(token => token.icon === 'search').label, UI_MESSAGES[locale].searchResults);
    assert.ok(model.detail.includes(UI_MESSAGES[locale].caching), locale);
    assert.equal(referenceRefreshState(busy, true, false, locale).title, UI_MESSAGES[locale].refreshingRestart);
    assert.equal(referenceRefreshState(null, false, false, locale).title, UI_MESSAGES[locale].connectingReferences);
    assert.equal(referenceRefreshState(null, true, true, locale).title, UI_MESSAGES[locale].selectingReference);
  }
  assert.equal(referenceStatus({ progress, locale: 'en' }).tokens.find(token => token.icon === 'list').value, '1,234');
  assert.equal(referenceStatus({ progress, locale: 'de' }).tokens.find(token => token.icon === 'list').value, '1.234');
});

test('문자 아이콘은 음의 베어링·비대칭 높이와 서로 다른 기준선에서도 잉크 중심을 맞춘다', () => {
  const samples = [
    { actualBoundingBoxLeft: -2.25, actualBoundingBoxRight: 12.75, actualBoundingBoxAscent: 10.25, actualBoundingBoxDescent: 2.5 },
    { actualBoundingBoxLeft: 9, actualBoundingBoxRight: -2, actualBoundingBoxAscent: 2, actualBoundingBoxDescent: 8 },
    { actualBoundingBoxLeft: 4, actualBoundingBoxRight: 8, actualBoundingBoxAscent: -1, actualBoundingBoxDescent: 7 },
  ];
  for (const metrics of samples) for (const baseline of [-3, 0, 7.5, 14]) for (const size of [18, 24.5]) {
    const position = glyphPosition(metrics, baseline, size);
    assert.ok(position, JSON.stringify({ metrics, baseline, size }));
    const inkLeft = position.left - metrics.actualBoundingBoxLeft;
    const inkRight = position.left + metrics.actualBoundingBoxRight;
    const inkTop = position.top + baseline - metrics.actualBoundingBoxAscent;
    const inkBottom = position.top + baseline + metrics.actualBoundingBoxDescent;
    assert.ok(Math.abs((inkLeft + inkRight) / 2 - size / 2) < 1e-9, 'horizontal ink center');
    assert.ok(Math.abs((inkTop + inkBottom) / 2 - size / 2) < 1e-9, 'vertical ink center');
  }
  const metrics = samples[0];
  assert.deepEqual(glyphPosition(metrics, 12), glyphPosition(metrics, 12, 18), 'default frame is 18px');
});

test('문자 아이콘의 경계값이 없거나 유효한 잉크 영역이 아니면 기본 배치로 돌아간다', () => {
  const good = { actualBoundingBoxLeft: 2, actualBoundingBoxRight: 8, actualBoundingBoxAscent: 9, actualBoundingBoxDescent: 3 };
  for (const metrics of [null, undefined, {}, { width: 10 },
    { ...good, actualBoundingBoxLeft: -8 }, { ...good, actualBoundingBoxLeft: -9 },
    { ...good, actualBoundingBoxDescent: -9 }, { ...good, actualBoundingBoxDescent: -10 }]) {
    assert.equal(glyphPosition(metrics, 12), null);
  }
  for (const key of Object.keys(good)) for (const invalid of [NaN, Infinity, -Infinity, undefined, '5']) {
    assert.equal(glyphPosition({ ...good, [key]: invalid }, 12), null, `${key}: ${String(invalid)}`);
  }
  for (const baseline of [NaN, Infinity, -Infinity, undefined, '12']) {
    assert.equal(glyphPosition(good, baseline), null, `baseline: ${String(baseline)}`);
  }
  for (const size of [0, -1, NaN, Infinity, -Infinity, '18']) {
    assert.equal(glyphPosition(good, 12, size), null, `size: ${String(size)}`);
  }
});


function focusGateFixture(props = {}) {
  const input = {}, row = {}, outside = {};
  const attributes = new Map([['data-state', 'open']]);
  const members = new Set([input, row]);
  const menu = { id: 'reference-focus-menu', isConnected: true,
    getAttribute: name => attributes.get(name) ?? null,
    contains(target) {
      if (target?.notANode) throw new TypeError('Expected Node');
      return target === menu || members.has(target);
    }, __reactProps$fixture: Object.freeze(props) };
  let registered = [menu];
  return { menu, input, row, outside, attributes,
    getMenus: () => registered.values(), setMenus: menus => { registered = menus; } };
}

test('참조 목록 포커스 이탈만 무시하고 동결된 원본 props와 선택·키보드 콜백은 보존한다', () => {
  let blurred = 0, captured = 0, clicked = 0, keyed = 0;
  const h = focusGateFixture({ onBlur: () => blurred++, onBlurCapture: () => captured++,
    onClick: () => clicked++, onKeyDown: () => keyed++ });
  const original = h.menu.__reactProps$fixture;
  const gate = new ReferenceFocusGate(h.getMenus);
  gate.prepare(h.menu);
  const patched = h.menu.__reactProps$fixture;
  assert.notEqual(patched, original);
  assert.notEqual(patched.onBlur, original.onBlur);
  assert.notEqual(patched.onBlurCapture, original.onBlurCapture);
  for (const relatedTarget of [h.outside, null, { notANode: true }]) {
    const event = { target: h.input, relatedTarget };
    patched.onBlur(event); patched.onBlurCapture(event);
  }
  assert.equal(blurred, 0); assert.equal(captured, 0);
  patched.onClick(); patched.onKeyDown();
  assert.equal(clicked, 1); assert.equal(keyed, 1);
  assert.equal(patched.onClick, original.onClick); assert.equal(patched.onKeyDown, original.onKeyDown);
  original.onBlur({}); original.onBlurCapture({});
  assert.equal(blurred, 1); assert.equal(captured, 1);
  assert.equal(Object.isFrozen(original), true);
});

test('목록 내부 포커스 이동은 원래 핸들러의 this·인수·반환값을 유지한다', () => {
  const calls = [], receiver = {};
  const original = function (...args) { calls.push({ receiver: this, args }); return 'native blur'; };
  const h = focusGateFixture({ onBlur: original, onBlurCapture: original });
  const gate = new ReferenceFocusGate(h.getMenus);
  gate.prepare(h.menu);
  const event = { target: h.input, relatedTarget: h.row }, extra = {};
  for (const name of ['onBlur', 'onBlurCapture']) {
    assert.equal(h.menu.__reactProps$fixture[name].call(receiver, event, extra), 'native blur');
  }
  assert.equal(calls.length, 2);
  for (const call of calls) { assert.equal(call.receiver, receiver); assert.deepEqual(call.args, [event, extra]); }
});

test('닫히는 중·연결 해제·등록 해제된 목록의 blur 정리는 가로막지 않는다', () => {
  let blurred = 0;
  const h = focusGateFixture({ onBlur: () => blurred++, onBlurCapture: () => blurred++ });
  const gate = new ReferenceFocusGate(h.getMenus);
  gate.prepare(h.menu);
  const blur = () => {
    h.menu.__reactProps$fixture.onBlur({ target: h.input, relatedTarget: h.outside });
    h.menu.__reactProps$fixture.onBlurCapture({ target: h.input, relatedTarget: null });
  };
  h.attributes.set('data-state', 'closed'); blur();
  h.attributes.set('data-state', 'open'); h.menu.isConnected = false; blur();
  h.menu.isConnected = true; h.setMenus([]); blur();
  assert.equal(blurred, 6);
  for (const type of ['pointerdown', 'click']) gate.handle({ type, target: h.outside });
  assert.equal(blurred, 6);
});

test('focus 캡처에서 새 React props를 다시 준비하되 실제 포커스 이벤트는 취소하지 않는다', () => {
  let blurred = 0;
  const h = focusGateFixture({ onBlur: () => blurred++ });
  const gate = new ReferenceFocusGate(h.getMenus);
  gate.prepare(h.menu);
  const once = h.menu.__reactProps$fixture;
  gate.prepare(h.menu);
  assert.equal(h.menu.__reactProps$fixture, once, 'same prepared props must not wrap twice');
  for (const type of ['blur', 'focusout']) {
    h.menu.__reactProps$fixture = Object.freeze({ onBlur: () => blurred += 10, onFocus: () => 'native focus' });
    const event = { type, target: h.input, relatedTarget: h.outside,
      stopPropagation: () => assert.fail('focus propagation blocked'),
      stopImmediatePropagation: () => assert.fail('focus propagation blocked'),
      preventDefault: () => assert.fail('real focus movement prevented') };
    gate.handle(event);
    const patched = h.menu.__reactProps$fixture;
    patched.onBlur(event);
    assert.equal(blurred, type === 'blur' ? 0 : 10);
    assert.equal(patched.onFocus(), 'native focus');
    patched.onBlur({ target: h.input, relatedTarget: h.row });
  }
  assert.equal(blurred, 20);
});

test('바깥 pointerdown·click은 가로채지 않고 원래 바깥 클릭 동작에 맡긴다', () => {
  let blurred = 0, nativePointer = 0, nativeClick = 0;
  const h = focusGateFixture({ onBlur: () => blurred++,
    onPointerDownCapture: () => nativePointer++, onClick: () => nativeClick++ });
  const original = h.menu.__reactProps$fixture;
  const gate = new ReferenceFocusGate(h.getMenus);
  gate.prepare(h.menu);
  const patched = h.menu.__reactProps$fixture;
  for (const type of ['pointerdown', 'click']) {
    const event = { type, target: h.outside,
      stopPropagation: () => assert.fail('outside control interaction blocked'),
      stopImmediatePropagation: () => assert.fail('outside control interaction blocked'),
      preventDefault: () => assert.fail('outside control default action prevented') };
    assert.equal(gate.handle(event), false);
    assert.equal(h.menu.__reactProps$fixture, patched, 'pointer events must not rebuild or invoke handlers');
    h.menu.__reactProps$fixture.onBlur({ target: h.input, relatedTarget: h.outside });
    assert.equal(blurred, 0, 'a pointer event must not relax focus-only protection');
  }
  assert.equal(patched.onPointerDownCapture, original.onPointerDownCapture);
  assert.equal(patched.onClick, original.onClick);
  assert.equal(nativePointer, 0); assert.equal(nativeClick, 0, 'the gate does not call native pointer handlers itself');
  patched.onPointerDownCapture(); patched.onClick();
  assert.equal(nativePointer, 1); assert.equal(nativeClick, 1);
});

test('목록 내부·자기 트리거 클릭과 Escape 핸들러도 교체하거나 호출하지 않는다', () => {
  let clicked = 0, escaped = 0;
  const h = focusGateFixture({ onBlur() {}, onClick: () => clicked++,
    onKeyDown(event) { if (event.key === 'Escape') escaped++; } });
  const original = h.menu.__reactProps$fixture;
  const gate = new ReferenceFocusGate(h.getMenus);
  const trigger = { closest: () => assert.fail('the focus gate must not inspect click targets') };
  for (const type of ['pointerdown', 'click']) for (const target of [h.input, h.row, trigger]) {
    assert.equal(gate.handle({ type, target }), false);
  }
  assert.equal(gate.handle({ type: 'keydown', key: 'Escape', target: h.input }), false);
  assert.equal(h.menu.__reactProps$fixture, original, 'native click and key handling remains untouched');
  assert.equal(clicked, 0); assert.equal(escaped, 0);
  gate.prepare(h.menu);
  assert.equal(h.menu.__reactProps$fixture.onClick, original.onClick);
  assert.equal(h.menu.__reactProps$fixture.onKeyDown, original.onKeyDown);
  h.menu.__reactProps$fixture.onClick();
  h.menu.__reactProps$fixture.onKeyDown({ key: 'Escape' });
  assert.equal(clicked, 1); assert.equal(escaped, 1);
});

test('등록한 참조 목록만 보호하고 관련 없는 UI의 blur 핸들러는 그대로 둔다', () => {
  let referenceBlur = 0, unrelatedBlur = 0;
  const h = focusGateFixture({ onBlur: () => referenceBlur++ });
  const unrelated = focusGateFixture({ onBlur: () => unrelatedBlur++ });
  const original = unrelated.menu.__reactProps$fixture;
  const gate = new ReferenceFocusGate(h.getMenus);
  gate.handle({ type: 'focusout', target: unrelated.input, relatedTarget: h.outside });
  assert.equal(unrelated.menu.__reactProps$fixture, original);
  original.onBlur({ target: unrelated.input, relatedTarget: h.outside });
  assert.equal(unrelatedBlur, 1);
  gate.handle({ type: 'focusout', target: h.input, relatedTarget: h.outside });
  h.menu.__reactProps$fixture.onBlur({ target: h.input, relatedTarget: h.outside });
  assert.equal(referenceBlur, 0);
  const withoutReactProps = { isConnected: true, contains: () => true, getAttribute: () => 'open' };
  assert.doesNotThrow(() => gate.prepare(withoutReactProps));
});

// Shaped like Radix Menu in the live bundle: Menu root effects -> Popper -> MenuProvider(content) -> ... -> content node.
function windowBlurFixture({ react18 = false, cleanupSource = null } = {}) {
  const listeners = new Set(), removed = [];
  const view = {
    addEventListener(type, fn) { if (type === 'blur') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'blur') { listeners.delete(fn); removed.push(fn); } },
    dispatchBlur() { for (const fn of [...listeners]) if (listeners.has(fn)) fn({ type: 'blur', target: view }); },
  };
  const focus = focusGateFixture({ onBlur() {} });
  const menu = focus.menu;
  const state = { open: true, closed: 0, keyboardCleanup: 0 };
  const onOpenChange = open => { if (!open) { state.open = false; state.closed++; } };
  const keyboardEffect = {
    tag: 9, deps: [],
    create: () => { document.addEventListener('keydown', () => {}); return () => { state.keyboardCleanup++; }; },
  };
  const blurEffect = { tag: 9 };
  blurEffect.create = cleanupSource ? cleanupSource.create : () => {
    if (!state.open) return;
    const handleBlur = () => onOpenChange(false);
    return window.addEventListener('blur', handleBlur), () => window.removeEventListener('blur', handleBlur);
  };
  const run = effect => {
    // Evaluate the effect against the fake window, as React would run it in the page.
    const destroy = new Function('window', 'document', 'state', 'onOpenChange',
      `return (${Function.prototype.toString.call(effect.create)})()`)(view, { addEventListener() {} }, state, onOpenChange);
    if (react18) effect.destroy = destroy; else effect.inst = { destroy };
  };
  const mount = () => {
    for (const effect of [keyboardEffect, blurEffect]) run(effect);
    keyboardEffect.inst && (keyboardEffect.inst.destroy = () => { state.keyboardCleanup++; });
    if (react18) keyboardEffect.destroy = () => { state.keyboardCleanup++; };
  };
  keyboardEffect.next = blurEffect; blurEffect.next = keyboardEffect;
  const root = { type: { name: 'Menu' }, memoizedProps: { open: true }, updateQueue: { lastEffect: blurEffect }, return: null };
  const popper = { memoizedProps: {}, updateQueue: null, return: root };
  const provider = { memoizedProps: { scope: undefined, open: true, onOpenChange, content: menu }, return: popper };
  const rootProvider = { memoizedProps: { onClose() {} }, return: provider };
  const content = { memoizedProps: { role: 'menu' }, return: rootProvider };
  menu.__reactFiber$fixture = content;
  mount();
  return { ...focus, view, listeners, removed, state, root, provider, keyboardEffect, blurEffect, mount };
}

test('창 전환 window blur에서 참조 메뉴의 네이티브 blur 리스너만 해제해 목록을 유지한다', () => {
  for (const react18 of [false, true]) {
    const h = windowBlurFixture({ react18 });
    const gate = new ReferenceFocusGate(h.getMenus, h.view);
    assert.equal(h.listeners.size, 1);
    // The gate is registered as a window capture listener before the app's listener.
    const event = { type: 'blur', target: h.view,
      stopPropagation: () => assert.fail('window blur propagation blocked'),
      stopImmediatePropagation: () => assert.fail('window blur propagation blocked'),
      preventDefault: () => assert.fail('window blur default prevented') };
    assert.equal(gate.handle(event), true);
    h.view.dispatchBlur();
    assert.equal(h.state.closed, 0, 'the reference menu stays open');
    assert.equal(h.listeners.size, 0);
    assert.equal(h.state.keyboardCleanup, 0, 'other Menu effects are left alone');
    assert.equal(gate.windowBlurReleases, 1);
    // Repeated window blur does not call the same cleanup again.
    assert.equal(gate.handle(event), false);
    assert.equal(h.removed.length, 1);
    // Reopening runs the effect again; the new listener is released on the next window blur.
    h.mount();
    assert.equal(h.listeners.size, 1);
    assert.equal(gate.handle(event), true);
    h.view.dispatchBlur();
    assert.equal(h.state.closed, 0);
    assert.equal(gate.windowBlurReleases, 2);
  }
});

test('닫힘·연결 해제·미등록 목록과 요소 blur에서는 네이티브 window blur 닫기를 유지한다', () => {
  const cases = [
    h => h.attributes.set('data-state', 'closed'),
    h => { h.menu.isConnected = false; },
    h => h.setMenus([]),
  ];
  for (const change of cases) {
    const h = windowBlurFixture();
    const gate = new ReferenceFocusGate(h.getMenus, h.view);
    change(h);
    assert.equal(gate.handle({ type: 'blur', target: h.view }), false);
    h.view.dispatchBlur();
    assert.equal(h.state.closed, 1);
  }
  const h = windowBlurFixture();
  const gate = new ReferenceFocusGate(h.getMenus, h.view);
  gate.handle({ type: 'blur', target: h.input, relatedTarget: null });
  gate.handle({ type: 'focusout', target: h.view });
  assert.equal(h.listeners.size, 1, 'only a blur targeting the window releases the listener');
  const withoutView = new ReferenceFocusGate(h.getMenus);
  assert.equal(withoutView.handle({ type: 'blur', target: h.view }), false);
  assert.equal(h.listeners.size, 1);
});

test('다른 메뉴 provider를 넘거나 다른 정리까지 포함한 cleanup은 호출하지 않는다', () => {
  {
    // A parent menu's root above another provider must not be released for this menu.
    const h = windowBlurFixture();
    const nested = { memoizedProps: { content: { nodeType: 1 } }, return: h.root };
    h.provider.return.return = nested;
    h.provider.return = { memoizedProps: {}, return: nested };
    const gate = new ReferenceFocusGate(h.getMenus, h.view);
    assert.equal(gate.handle({ type: 'blur', target: h.view }), false);
    assert.equal(h.listeners.size, 1);
  }
  {
    // Shared hooks that also remove resize or other listeners are not this menu's dedicated window blur effect.
    const h = windowBlurFixture({ cleanupSource: { create: () => {
      const handleBlur = () => onOpenChange(false), resize = () => {};
      window.addEventListener('blur', handleBlur);
      return () => { window.removeEventListener('blur', handleBlur); window.removeEventListener('resize', resize); };
    } } });
    const gate = new ReferenceFocusGate(h.getMenus, h.view);
    assert.equal(gate.handle({ type: 'blur', target: h.view }), false);
    assert.equal(h.listeners.size, 1);
  }
  {
    // Without a provider whose content is this menu, nothing is released.
    const h = windowBlurFixture();
    h.provider.memoizedProps = { ...h.provider.memoizedProps, content: null };
    const gate = new ReferenceFocusGate(h.getMenus, h.view);
    assert.equal(gate.handle({ type: 'blur', target: h.view }), false);
    assert.equal(h.listeners.size, 1);
  }
  {
    // A throwing cleanup keeps the native listener and does not escape the window listener.
    const h = windowBlurFixture();
    h.blurEffect.inst.destroy = function () { window.removeEventListener('blur', boom); };
    const gate = new ReferenceFocusGate(h.getMenus, h.view);
    assert.doesNotThrow(() => gate.handle({ type: 'blur', target: h.view }));
    assert.equal(gate.windowBlurReleases, 0);
  }
});


test('참조 버튼으로 들어오는 직전 요소의 out 이벤트에서 재렌더된 호버 props를 다시 막고 이벤트는 통과시킨다', () => {
  let hovered = 0;
  const button = { __reactProps$fixture: { onPointerEnter: () => hovered++ } };
  const sibling = {};
  const gate = new ReferenceClickGate(target => target === button ? button : null);
  gate.prepare(button);
  // A re-render replaces DOM-side props without any attribute mutation.
  button.__reactProps$fixture = { onPointerEnter: () => hovered++, onMouseEnter: () => hovered++ };
  for (const type of ['pointerout', 'mouseout']) {
    const event = { type, target: sibling, relatedTarget: button,
      stopImmediatePropagation: () => assert.fail('the previous element\'s leave event must still propagate') };
    assert.equal(gate.handle(event), false);
  }
  button.__reactProps$fixture.onPointerEnter(); button.__reactProps$fixture.onMouseEnter();
  assert.equal(hovered, 0, 'React reads the refreshed props when it derives onPointerEnter from the out event');
  const unrelated = { __reactProps$fixture: Object.freeze({ onPointerEnter: () => hovered++ }) };
  gate.handle({ type: 'pointerout', target: sibling, relatedTarget: unrelated });
  unrelated.__reactProps$fixture.onPointerEnter();
  assert.equal(hovered, 1);
});

test('같은 상태줄 모델은 다시 그리지 않아 진행 애니메이션과 툴팁을 유지하고 값·언어가 바뀌면 다시 그린다', () => {
  const previous = globalThis.document;
  const element = () => ({ children: [], attributes: {}, classList: { add() {} }, style: {},
    append(...nodes) { this.children.push(...nodes); }, setAttribute(name, value) { this.attributes[name] = value; } });
  globalThis.document = { documentElement: { lang: 'en' }, createElement: element, createTextNode: text => ({ text }) };
  try {
    let renders = 0;
    const node = { ...element(), replaceChildren() { renders++; } };
    const model = () => referenceStatus({ progress: { discovered: 3, ready: 1, failed: 0, pending: 2, total: 3, complete: false },
      pages: 1, caching: true });
    renderUiStatus(node, model()); renderUiStatus(node, model());
    assert.equal(renders, 1, 'an unchanged progress tick must keep the existing nodes');
    renderUiStatus(node, referenceStatus({ progress: { discovered: 3, ready: 2, failed: 0, pending: 1, total: 3, complete: false },
      pages: 1, caching: true }));
    assert.equal(renders, 2);
    globalThis.document.documentElement.lang = 'ko';
    renderUiStatus(node, referenceStatus({ progress: { discovered: 3, ready: 2, failed: 0, pending: 1, total: 3, complete: false },
      pages: 1, caching: true }));
    assert.equal(renders, 3, 'a language change re-renders');
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});

test('대체된 큰 미리보기 작업(AbortError)은 마지막 시도에서도 실패가 아니라 대기로 남긴다', async () => {
  let loads = 0;
  const h = previewLoaderHarness({ load: async () => { loads++; throw new DOMException('Preview superseded', 'AbortError'); } });
  const item = ref('one');
  h.register([item]); h.loader.finish('scope-a', [item]);
  await until(() => h.loader.tasks.size === 0, 'superseded preview task did not settle');
  assert.equal(loads, CONFIG.cacheAttempts, 'a superseded write is still retried');
  assert.equal(h.loader.inventory.summary().failed, 0);
  assert.equal(h.loader.inventory.summary().pending, 1);
  h.loader.reset(); h.cache.clear();
});

test('참조 변경 요청은 /me 사용자 ID와 다른 AccountUserId 소유자 범위의 저장 목록도 무효화한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const h = await cachedAccountHarness({ cached: [one], ageMinutes: 1 });
  assert.equal(h.database.stores.get('catalogs').has(h.key), true);
  const otherKey = JSON.stringify(['AccountUserId_user', 'other-account']);
  h.database.stores.get('catalogs').set(otherKey, { ...h.database.stores.get('catalogs').get(h.key), key: otherKey });
  await h.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images', {
    method: 'POST', headers: { 'ChatGPT-Account-ID': 'account' } });
  await until(() => !h.database.stores.get('catalogs').has(h.key), 'the stored owner-scoped catalog was not invalidated');
  assert.equal(h.database.stores.get('catalogs').has(otherKey), true, 'another account keeps its catalog');
  // After invalidation the next open verifies live instead of serving the stale snapshot.
  const before = h.calls.metadata.length;
  await h.open();
  assert.equal(h.calls.metadata.length, before + 1);
  h.cache.accessWrites.clear();
});

test('첫 목록 응답을 해석하지 못하면 앱의 원래 목록 요청을 그대로 통과시킨다', async () => {
  const h = cacheWorkerHarness({ pages: new Map(), request: () => new Response('not json', { headers: { 'Content-Type': 'text/plain' } }) });
  const response = await h.open();
  assert.equal(response.ok, true);
  assert.equal(await response.text(), 'not json');
  assert.equal(h.status().catalogFetchFailed, true);
});


// The database refuses the first `denials` opens, then behaves like the normal mock.
function flakyDatabase(denials, hooks = {}) {
  const base = mockDatabase(hooks);
  let opens = 0;
  return { stores: base.stores, get opens() { return opens; }, open(...args) {
    opens += 1;
    if (denials-- > 0) throw new DOMException('Denied', 'UnknownError');
    return base.open(...args);
  } };
}

test('IndexedDB 열기가 실패해도 새로고침 없이 다시 연결하고 멈춘 작은·큰 캐싱을 이어서 끝낸다', async () => {
  const items = ['one', 'two'].map(name => ({ ...ref(name), id: `AccountUserId_user~refimage_${name}` }));
  const database = flakyDatabase(1);
  const h = cacheWorkerHarness({ pages: new Map([[null, { items, next_cursor: null }]]), database, storageReopenMs: 30 });
  assert.equal((await (await h.open()).json()).items.length, 2, 'the catalog is served from the server meanwhile');
  await until(() => h.status().thumbnailProgress.complete && h.status().previewProgress.complete, 'caching did not resume after reconnecting');
  assert.equal(h.status().cacheStorageReconnects, 1);
  assert.equal(h.status().cacheStorageFailed, false);
  assert.equal(h.status().previewCachePaused, false);
  assert.equal(database.stores.get('thumbnails').size, 2);
  assert.equal(database.stores.get('previews').size, 2);
  assert.ok(database.opens >= 2);
  h.cache.accessWrites.clear();
});

test('다른 탭의 스키마 변경으로 닫힌 연결은 다음 요청에서 다시 열고 그동안의 요청도 실패로 남기지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const database = flakyDatabase(0);
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]), database, storageReopenMs: 30 });
  await h.open();
  await until(() => h.status().thumbnailProgress.complete, 'initial caching did not finish');
  const storage = h.cache.storage, connection = storage.db;
  assert.ok(connection);
  connection.onversionchange();
  assert.equal(storage.db, null, 'a versionchange closes and forgets the connection');
  assert.ok(await storage.get('thumbnails', [...database.stores.get('thumbnails').keys()][0]));
  assert.equal(h.status().cacheStorageReconnects, 1);
  assert.equal(database.opens, 2);
  h.cache.accessWrites.clear();
});

test('재연결은 용량 부족 같은 쓰기 오류로 멈춘 캐싱은 다시 시작하지 않는다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const database = flakyDatabase(0, { commit: async (store, mode) => {
    if (store === 'thumbnails' && mode === 'readwrite') throw new Error('QuotaExceededError');
  } });
  const h = cacheWorkerHarness({ pages: new Map([[null, { items: [one], next_cursor: null }]]), database, storageReopenMs: 30 });
  await h.open();
  await until(() => h.status().thumbnailProgress.failed === 1, 'quota failure did not settle');
  h.cache.storage.db.onversionchange();
  await h.cache.storage.get('catalogs', 'missing');
  assert.equal(h.status().cacheStorageReconnects, 1);
  assert.equal(h.status().cacheStorageFailed, true, 'a quota failure keeps the existing reload policy');
  assert.equal(h.status().thumbnailProgress.failed, 1);
  assert.equal(h.calls.images.length, 1);
});


test('입력창 @ 후보 행은 React 키 reference-image:<id>로 참조 ID를 찾고 강조 상태만 따른다', () => {
  const id = 'AccountUserId_user~refimage_one';
  const row = { __reactFiber$x: { key: null, return: { key: null, return: { key: `reference-image:${id}`, return: null } } } };
  assert.equal(mentionReferenceId(row), id);
  assert.equal(mentionReferenceId({ __reactFiber$x: { key: 'other:1', return: null } }), null);
  assert.equal(mentionReferenceId({}), null, 'rows without React internals are ignored');
  let deep = { key: `reference-image:${id}`, return: null };
  for (let i = 0; i < 12; i++) deep = { key: null, return: deep };
  assert.equal(mentionReferenceId({ __reactFiber$x: deep }), null, 'the lookup stays near the row');
  const attrs = values => ({ getAttribute: name => values[name] ?? null });
  assert.equal(mentionHighlighted(attrs({ 'aria-selected': 'true' })), true);
  assert.equal(mentionHighlighted(attrs({ 'aria-current': 'true' })), true);
  assert.equal(mentionHighlighted(attrs({ 'aria-selected': 'false' })), false);
  assert.equal(mentionHighlighted(null), false);
});

test('강조된 @ 후보는 어느 섹션이든 참조 key가 있는 행만 고른다(정확히 일치 섹션 포함)', () => {
  const referenceRow = { __reactFiber$x: { key: null, return: { key: 'reference-image:AccountUserId_u~refimage_1', return: null } } };
  const otherRow = { __reactFiber$x: { key: 'file:1', return: null } };
  const section = row => ({ querySelector: selector => {
    assert.match(selector, /aria-selected="true"/); assert.match(selector, /aria-current="true"/); return row; } });
  const root = sections => ({ querySelectorAll: selector => { assert.equal(selector, '[data-mention-section-id]'); return sections; } });
  const exact = section(referenceRow);
  assert.deepEqual(highlightedMention(root([section(null), section(otherRow), exact])), { row: referenceRow, section: exact });
  assert.equal(highlightedMention(root([section(otherRow)])), null, 'a highlighted file or tool row is not a reference');
  assert.equal(highlightedMention(root([])), null);
});


test('@ 후보 행의 아이콘 props에서 이미지 포인터를, 참조 ID에서 소유자 범위를 읽는다', () => {
  const icon = { memoizedProps: { assetPointer: 'sediment://file_one', thumbnailAssetPointer: 'sediment://file_one_thumb' }, child: null, sibling: null };
  const label = { memoizedProps: { children: 'one' }, child: null, sibling: icon };
  const row = { __reactFiber$x: { child: { memoizedProps: {}, child: label, sibling: null }, return: null } };
  assert.deepEqual(mentionImagePointers(row), { asset_pointer: 'sediment://file_one', thumbnail_asset_pointer: 'sediment://file_one_thumb' });
  // Off-screen rows render a placeholder; the keyed row component still carries the entry's icon element.
  const keyed = { key: 'reference-image:x', memoizedProps: { children: { props: { entry: { iconElement: { props: {
    assetPointer: 'sediment://file_two', thumbnailAssetPointer: null } } } } } }, return: null };
  assert.deepEqual(mentionImagePointers({ __reactFiber$x: { child: null, return: keyed } }),
    { asset_pointer: 'sediment://file_two', thumbnail_asset_pointer: null });
  const external = { __reactFiber$x: { child: { memoizedProps: { assetPointer: 'https://example.test/a.png' }, child: null, sibling: null }, return: null } };
  assert.equal(mentionImagePointers(external), null, 'only sediment pointers address the preview cache');
  assert.equal(mentionImagePointers({}), null);
  assert.equal(referenceOwner('AccountUserId_abc-1~refimage_9'), 'AccountUserId_abc-1');
  assert.equal(referenceOwner('refimage_9'), null);
  assert.equal(referenceOwner(null), null);
});


test('입력창 @ 후보의 참조 섹션이 열리면 참조 메뉴 열기처럼 저장된 채팅의 캐싱을 시작한다', async () => {
  const items = ['one', 'two'].map(name => ({ ...ref(name), id: `AccountUserId_user~refimage_${name}` }));
  let sections = [];
  const h = cacheWorkerHarness({ pages: new Map([[null, { items, next_cursor: null }]]), managed: true,
    querySelectorAll: selector => selector === '[data-mention-section-id="reference-images"]' ? sections : [] });
  await h.login(); await until(() => h.status().identityReady, 'identity unavailable');
  h.menuController.updateMenus();
  assert.equal(h.calls.metadata.length, 0, 'no suggestions open: nothing starts');
  assert.equal(h.chatStorage.getItem(CHAT_CACHE_RECENT_KEY), null);
  sections = [{ querySelector: () => null }];
  h.menuController.updateMenus(); h.menuController.updateMenus();
  assert.deepEqual(JSON.parse(h.chatStorage.getItem(CHAT_CACHE_RECENT_KEY)), ['test'], 'the chat is registered like a menu open');
  await until(() => h.status().thumbnailProgress.complete && h.status().previewProgress.complete, 'opening @ suggestions did not cache');
  assert.equal(h.calls.metadata.length, 1, 'one catalog request while the suggestions stay open');
  assert.equal(h.calls.images.length, 2);
  // Closing and reopening the suggestions inside 30 minutes reuses the catalog.
  sections = []; h.menuController.updateMenus();
  sections = [{ querySelector: () => null }]; h.menuController.updateMenus();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.metadata.length, 1);
  h.cache.accessWrites.clear();
});

test('새 채팅처럼 저장된 채팅 ID가 없으면 @ 후보를 열어도 캐싱을 시작하지 않는다', async () => {
  const items = [{ ...ref('one'), id: 'AccountUserId_user~refimage_one' }];
  const h = cacheWorkerHarness({ pages: new Map([[null, { items, next_cursor: null }]]), managed: true, href: 'https://chatgpt.com/',
    querySelectorAll: selector => selector === '[data-mention-section-id="reference-images"]' ? [{ querySelector: () => null }] : [] });
  await h.login(); await until(() => h.status().identityReady, 'identity unavailable');
  h.menuController.updateMenus();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.metadata.length, 0);
  assert.equal(h.status().cacheChat.running, false);
});


// A page where caching is off (managed gate) with a stored catalog for the logged-in user.
async function storedCatalogHarness({ href, ageMinutes = 60, account = 'account', identity = 'initial-user' } = {}) {
  const items = ['one', 'two'].map(name => ({ ...ref(name), id: `AccountUserId_user~refimage_${name}` }));
  const database = mockDatabase();
  const h = cacheWorkerHarness({ pages: new Map([[null, { items, next_cursor: null }]]), database, managed: true, href });
  await new Promise(resolve => setImmediate(resolve));
  const key = seedCatalog(database, items, { account, identity, ageMinutes });
  await h.login(); await until(() => h.status().identityReady, 'identity unavailable');
  return { ...h, items, key };
}

test('캐싱하지 않는 화면(스페이스 등)의 참조 목록 요청은 저장된 카탈로그로 읽기 전용 응답한다', async () => {
  const h = await storedCatalogHarness({ href: 'https://chatgpt.com/space/file/libfile_x' });
  const body = await (await h.open()).json();
  assert.deepEqual(body.items.map(item => item.id), h.items.map(item => item.id));
  assert.equal(body.next_cursor, null, 'the whole stored list ends the app page loop');
  assert.equal(h.calls.metadata.length, 0, 'no catalog request reaches the network');
  const status = h.status();
  assert.equal(status.storedCatalogServes, 1);
  assert.equal(status.cacheChat.running, false, 'serving the list does not start caching');
  assert.equal(status.scopeReady, false);
  assert.equal(h.calls.images.length, 0);
  assert.equal(h.chatStorage.getItem(CHAT_CACHE_RECENT_KEY), null, 'nothing is registered');
  // Later cursor pages and other accounts pass through unchanged.
  await h.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50&cursor=tail', { headers: { 'ChatGPT-Account-ID': 'account' } });
  await h.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { 'ChatGPT-Account-ID': 'other' } });
  assert.deepEqual(h.calls.metadata, ['tail', null]);
});

test('저장 카탈로그가 없거나 24시간이 지났거나 다른 사용자의 것이면 원래 목록 요청을 그대로 보낸다', async () => {
  for (const options of [{ ageMinutes: 25 * 60 }, { identity: 'someone-else' }]) {
    const h = await storedCatalogHarness({ href: 'https://chatgpt.com/', ...options });
    await h.open();
    assert.equal(h.calls.metadata.length, 1);
    assert.equal(h.status().storedCatalogServes, 0);
  }
});


test('@ 후보 행의 아이콘 칸은 이미지·대체 아이콘에서 아이콘 크기를 넘지 않는 가장 바깥 조상으로 찾는다', () => {
  const box = (width, parentElement) => ({ parentElement, getBoundingClientRect: () => ({ width, height: width }) });
  const row = box(320, null);
  const content = box(300, row);       // label + icon line: wider than an icon
  const slot = box(20, content);       // the icon slot ChatGPT keeps stable
  const fill = box(20, slot);          // size-full wrapper
  const glyph = box(14, fill);         // img, or the fallback glyph while evicted
  let selector = null;
  row.querySelector = value => { selector = value; return glyph; };
  assert.equal(mentionIconBox(row), slot);
  assert.match(selector, /img:not\(\[data-ref-fast-mention-icon\]\)/, 'the overlay itself is never the anchor');
  assert.match(selector, /svg/);
  assert.equal(mentionIconBox({ querySelector: () => null }), null, 'an unrendered placeholder row has no icon box');
  // A composer pill wraps the 20×20 slot in a padded 23×16 inline span; the overlay must match the square slot.
  const pill = { parentElement: null, getBoundingClientRect: () => ({ width: 73, height: 19 }) };
  const wrapper = { parentElement: pill, getBoundingClientRect: () => ({ width: 23, height: 16 }) };
  const square = { parentElement: wrapper, getBoundingClientRect: () => ({ width: 20, height: 20 }) };
  const image = { parentElement: square, getBoundingClientRect: () => ({ width: 20, height: 20 }) };
  pill.querySelector = () => image;
  assert.equal(mentionIconBox(pill), square);
});


test('입력창·보낸 프롬프트의 참조 멘션 링크에서 참조 ID와 이미지 포인터를 읽는다', () => {
  const id = 'AccountUserId_user~refimage_one';
  const href = `chatgpt-reference-image://${encodeURIComponent(id)}?assetPointer=${encodeURIComponent('sediment://file_one')}&thumbnailAssetPointer=${encodeURIComponent('sediment://file_one_t')}`;
  assert.deepEqual(referencePill(href), { id, pointers: { asset_pointer: 'sediment://file_one', thumbnail_asset_pointer: 'sediment://file_one_t' } });
  assert.deepEqual(referencePill(`chatgpt-reference-image://${encodeURIComponent(id)}?assetPointer=sediment%3A%2F%2Ffile_two`).pointers,
    { asset_pointer: 'sediment://file_two', thumbnail_asset_pointer: null });
  for (const bad of [null, 'https://example.test/x', 'chatgpt-reference-image://', `chatgpt-reference-image://${id}`,
    `chatgpt-reference-image://${id}?assetPointer=https%3A%2F%2Fexample.test`, 'chatgpt-reference-image://%E0%A4%A']) {
    assert.equal(referencePill(bad), null, String(bad));
  }
});


test('조회 실패 기록은 정해진 시간 동안만 다시 찾지 않게 한다', () => {
  let now = 1000;
  const misses = new RecentMisses(60000, () => now);
  assert.equal(misses.has('a'), false);
  misses.add('a');
  assert.equal(misses.has('a'), true);
  now += 59999; assert.equal(misses.has('a'), true);
  now += 1; assert.equal(misses.has('a'), false, 'retried after the lifetime');
  assert.equal(misses.has('b'), false);
});

// Lightweight DOM tree stub for integration tests exercising ReferenceMenuController and ComposerMentions.
function createDomStub({ lang = 'en', hidden = true, selectors = () => [] } = {}) {
  const docListeners = new Map();
  class StubElement {
    constructor(tag = 'div', text = '') {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentElement = null;
      this.attributes = {};
      this.dataset = {};
      this.style = {};
      this.className = '';
      this.hidden = false;
      this.isConnected = true;
      this.listeners = new Map();
      this._text = text;
      this._rect = { top: 20, bottom: 50, left: 0, right: 200, width: 200, height: 30 };
      this.offsetWidth = 0;
      this.offsetHeight = 0;
      this.clientLeft = 0;
      this.clientTop = 0;
      this.classList = {
        _set: new Set(),
        add: (...names) => { for (const n of names) this.classList._set.add(n); },
        remove: (...names) => { for (const n of names) this.classList._set.delete(n); },
        contains: name => this.classList._set.has(name),
      };
    }
    get textContent() {
      return this.children.length ? this.children.map(c => c.textContent ?? c.nodeValue ?? '').join('') : this._text;
    }
    set textContent(value) { this._text = String(value); this.children = []; }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') { n.parentElement = this; n.isConnected = this.isConnected; this.children.push(n); }
        else this.children.push({ nodeType: 3, nodeValue: String(n), parentElement: this });
      }
    }
    prepend(...nodes) {
      const wrapped = nodes.map(n => {
        if (n && typeof n === 'object') { n.parentElement = this; n.isConnected = this.isConnected; return n; }
        return { nodeType: 3, nodeValue: String(n), parentElement: this };
      });
      this.children.unshift(...wrapped);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
      const disconnect = node => {
        node.isConnected = false;
        for (const c of node.children || []) disconnect(c);
      };
      disconnect(this);
    }
    setAttribute(name, value) {
      this.attributes[name] = String(value);
      if (name === 'id') this.id = String(value);
    }
    getAttribute(name) {
      if (name === 'src' && this.src !== undefined) return this.src;
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
    removeAttribute(name) {
      delete this.attributes[name];
      if (name === 'src') delete this.src;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      for (const fn of this.listeners.get(event.type) || []) fn(event);
    }
    contains(node) {
      if (!node) return false;
      if (node === this) return true;
      for (const c of this.children) if (c.nodeType === 1 && c.contains(node)) return true;
      return false;
    }
    matches(selector) {
      const s = selector.trim();
      if (s.includes(',')) return s.split(',').some(part => this.matches(part));
      if (s === '[role="menu"]') return this.getAttribute('role') === 'menu';
      if (s === '[role="menuitem"]') return this.getAttribute('role') === 'menuitem';
      if (s === '[data-leading-icon-slot="menu"]') return this.getAttribute('data-leading-icon-slot') === 'menu';
      if (s === '[data-ref-fast-thumbnail]') return this.dataset.refFastThumbnail !== undefined;
      if (s === '[data-ref-fast-icon]') return this.dataset.refFastIcon !== undefined;
      if (s === '[data-ref-fast-controls]') return this.dataset.refFastControls !== undefined;
      if (s === '[data-ref-fast-preview]') return this.dataset.refFastPreview !== undefined;
      if (s === '[data-ref-fast-mention-icon]') return this.dataset.refFastMentionIcon !== undefined;
      if (s === 'img:not([data-ref-fast-thumbnail])') return this.tagName === 'IMG' && this.dataset.refFastThumbnail === undefined;
      if (s === 'img:not([data-ref-fast-mention-icon])') return this.tagName === 'IMG' && this.dataset.refFastMentionIcon === undefined;
      if (s === '[data-list-navigation-item]') return this.hasAttribute('data-list-navigation-item');
      if (s === '[data-prompt-link-href]') return this.hasAttribute('data-prompt-link-href');
      if (s === '[aria-selected="true"]') return this.getAttribute('aria-selected') === 'true';
      if (s === '[aria-current="true"]') return this.getAttribute('aria-current') === 'true';
      if (s === '[aria-selected="true"], [aria-current="true"]') return this.getAttribute('aria-selected') === 'true' || this.getAttribute('aria-current') === 'true';
      if (/^[a-z0-9]+$/i.test(s)) return this.tagName === s.toUpperCase();
      return false;
    }
    closest(selector) {
      for (let node = this; node; node = node.parentElement) if (node.matches?.(selector)) return node;
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const c of node.children || []) {
          if (c.nodeType === 1) {
            if (c.matches(selector)) results.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    getBoundingClientRect() { return this._rect; }
  }
  const body = new StubElement('body');
  const document = {
    hidden,
    documentElement: { lang },
    body,
    head: null,
    createElement: tag => new StubElement(tag),
    createTextNode: text => ({ nodeType: 3, nodeValue: String(text), parentElement: null }),
    createTreeWalker(root) {
      const queue = [];
      const visit = node => {
        for (const c of node.children || []) {
          if (c.nodeType === 3) queue.push(c);
          else visit(c);
        }
      };
      visit(root);
      let idx = 0;
      return { nextNode: () => queue[idx++] || null };
    },
    addEventListener(type, fn) {
      const set = docListeners.get(type) || new Set();
      set.add(fn);
      docListeners.set(type, set);
    },
    emit(type, event = {}) { for (const fn of docListeners.get(type) || []) fn(event); },
    querySelectorAll: selector => selectors(selector),
    querySelector: selector => selectors(selector)[0] || null,
    getElementById: () => null,
  };
  return { StubElement, document, body, NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: () => ({ position: 'static', borderRadius: '' }) };
}

test('H1: ChatCacheSession 시작 실패 시 running 상태를 복구해 같은 채팅에서 다시 시도할 수 있다', async () => {
  let starts = 0;
  const session = new ChatCacheSession({
    storage: stateStorage(),
    start: async () => {
      starts += 1;
      if (starts === 1) throw new Error('Transient startup failure');
    },
    cancel: () => {},
  });
  session.route('https://chatgpt.com/c/chat-retry');
  session.credentials({ key: 'k1', headers: { Authorization: 'Bearer a' } });
  session.begin();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  assert.equal(session.running, false);
  assert.equal(session.controller, null);

  session.begin();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 2);
  assert.equal(session.running, true);

  // Managed runtime integration: 500 on startup list allows retry on next open in the same chat.
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  let startupFails = 1;
  const h = cacheWorkerHarness({
    pages: new Map([[null, { items: [one], next_cursor: null }]]),
    managed: true,
    request: () => {
      if (startupFails > 0) { startupFails -= 1; return new Response('{}', { status: 500 }); }
      return new Response(JSON.stringify({ items: [one], next_cursor: null }));
    },
  });
  await h.login();
  await until(() => h.status().identityReady, 'identity unavailable');
  h.catalog.refreshOnOpen();
  await until(() => h.calls.metadata.length === 1 && !h.status().cacheChat.running, 'failed start left running stuck true');
  h.catalog.refreshOnOpen();
  await until(() => h.status().cacheChat.running && h.status().thumbnailProgress.complete, 'same-chat retry did not succeed');
  assert.ok(h.calls.metadata.length >= 2);
  h.cache.accessWrites.clear();
});

test('H2: 일시 헤더를 제거하고 401 응답은 무시하며 동일 계정 토큰 회전 시 스코프를 유지한다', async () => {
  const dirty = new Headers({
    Authorization: 'Bearer v1', 'ChatGPT-Account-ID': 'acc', 'X-Test': 'keep',
    traceparent: '00-abc', tracestate: 's=1', baggage: 'b=1',
    'x-request-id': 'req-1', 'cf-ray': 'ray-1', 'x-client-request-id': 'creq-1',
    accept: 'text/event-stream', range: 'bytes=0-10',
    'if-none-match': '"e"', 'if-modified-since': 'Mon', 'if-match': '"m"', 'if-range': '"r"', 'if-unmodified-since': 'Tue',
    'content-type': 'application/json', 'content-length': '12', 'content-encoding': 'gzip',
  });
  const cleaned = cleanRequestHeaders(dirty);
  assert.equal(cleaned.get('Authorization'), 'Bearer v1');
  assert.equal(cleaned.get('ChatGPT-Account-ID'), 'acc');
  assert.equal(cleaned.get('X-Test'), 'keep');
  for (const dropped of ['traceparent', 'tracestate', 'baggage', 'x-request-id', 'cf-ray', 'x-client-request-id',
    'accept', 'range', 'if-none-match', 'if-modified-since', 'if-match', 'if-range', 'if-unmodified-since',
    'content-type', 'content-length', 'content-encoding']) {
    assert.equal(cleaned.has(dropped), false, `header should be stripped: ${dropped}`);
  }

  const seenHeaders = [];
  const transport = referenceTransport(async (req, reqInit) => {
    const merged = new Headers(req.headers);
    new Headers(reqInit?.headers).forEach((v, k) => merged.set(k, v));
    seenHeaders.push(merged);
    return new Response('{}');
  }, 'https://chatgpt.com/backend-api/files/library/reference-images', { headers: dirty }, 'https://chatgpt.com');
  await transport.list(null);
  assert.equal(seenHeaders[0].get('Authorization'), 'Bearer v1');
  assert.equal(seenHeaders[0].has('traceparent'), false);
  transport.setAuthorization('Bearer v2');
  await transport.verify('ref-1');
  assert.equal(seenHeaders[1].get('Authorization'), 'Bearer v2');
  assert.equal(seenHeaders[1].has('traceparent'), false);
  assert.equal(seenHeaders[1].has('range'), false);
  for (const [name, value] of seenHeaders[0]) {
    if (name !== 'authorization') assert.equal(seenHeaders[1].get(name), value, `list header kept after rotation: ${name}`);
  }

  // Full fetch wrapper integration: 401 does not seed credentials; 200 rotation preserves scope and updates transport headers.
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  let releaseFirstImage, releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  const firstImageGate = new Promise(resolve => { releaseFirstImage = resolve; });
  const authSeen = [];
  const signals = [];
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/test-h2',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
      const signal = init?.signal || (input instanceof Request ? input.signal : undefined);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
      if (url.pathname === '/backend-api/conversations') {
        const auth = headers.get('Authorization');
        if (auth === 'Bearer v2-slow') await slowGate;
        return new Response('{}', { status: auth === 'Bearer invalid-401' ? 401 : 200 });
      }
      if (url.pathname.endsWith('/reference-images')) {
        authSeen.push({ path: url.pathname, auth: headers.get('Authorization') });
        return new Response(JSON.stringify({ items: [one, two], next_cursor: null }));
      }
      if (url.pathname.endsWith('/thumbnail_url')) {
        authSeen.push({ path: url.pathname, auth: headers.get('Authorization') });
        const id = decodeURIComponent(url.pathname.split('/').at(-2));
        const item = [one, two].find(entry => entry.id === id);
        return new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=' + item.asset_pointer.slice('sediment://'.length) }));
      }
      if (url.pathname.endsWith('/estuary/content')) {
        const id = url.searchParams.get('id');
        authSeen.push({ path: url.pathname, id, auth: headers.get('Authorization') });
        signals.push(signal);
        if (id === 'file_one') await firstImageGate;
        return new Response('valid-image', { headers: { 'Content-Type': 'image/png' } });
      }
      throw new Error(`Unexpected URL: ${url.pathname}`);
    },
    indexedDB: mockDatabase(),
    Blob,
    innerHeight: 1000,
    document: {
      createElement: () => ({
        getContext: () => ({ drawImage() {} }),
        toBlob: cb => cb(new Blob(['scaled'], { type: 'image/webp' })),
        toDataURL: () => 'data:image/webp;base64,YWJj',
      }),
    },
    createImageBitmap: async () => ({ width: 900, height: 1200, close() {} }),
    window: context => ({
      localStorage: stateStorage(),
      history: { pushState() {}, replaceState() {} },
    }),
    expose: ['window.testCatalog = catalogController;', 'window.testCache = thumbnailCache;',
      'window.testTransport = () => activeTransport;', 'window.testScope = () => activeScope;',
      'window.testLoader = thumbnailLoader;'],
  });

  // Ensure sequential background downloads wait on file_one so token rotation catches it mid-flight.
  const firstLookupSignalCount = () => authSeen.filter(entry => entry.path.endsWith('/estuary/content')).length;
  // 401 before login must be ignored.
  await window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer invalid-401', 'ChatGPT-Account-ID': 'account' },
  });
  await window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer v1', 'ChatGPT-Account-ID': 'account', traceparent: '00-ignore' },
  });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'identity not ready');
  window.testCatalog.refreshOnOpen();
  await until(() => firstLookupSignalCount() >= 1, 'initial image download did not start');
  const scopeBefore = window.testScope();
  assert.ok(scopeBefore);

  // 401 after login must also be ignored.
  await window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer invalid-401', 'ChatGPT-Account-ID': 'account' },
  });
  assert.equal(window.testTransport().api ? true : false, true);

  // Routine 200 OK token rotation on the same user and account updates activeTransport in place without aborting active work.
  await window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer v2-rotated', 'ChatGPT-Account-ID': 'account', 'Accept': 'text/event-stream' },
  });
  assert.equal(window.testScope(), scopeBefore, 'activeScope must stay intact across same-account token rotation');
  assert.equal(signals[0].aborted, false, 'in-flight download must not be aborted on token rotation');

  releaseFirstImage();
  await until(() => window.__referenceMenuFastStatus().thumbnailProgress.complete &&
    window.__referenceMenuFastStatus().previewProgress.complete, 'downloads did not complete after token rotation');
  // Next request after rotation must use Bearer v2-rotated.
  await window.testTransport().api.verify(two.id);
  const lastVerify = authSeen.filter(entry => entry.path.endsWith('/thumbnail_url')).at(-1);
  assert.equal(lastVerify.auth, 'Bearer v2-rotated');

  // Credentials follow request order: a slow request sent with an older token must not replace a newer one.
  const slowRequest = window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer v2-slow', 'ChatGPT-Account-ID': 'account' },
  });
  await window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer v3', 'ChatGPT-Account-ID': 'account', 'X-Route-Hint': 'conversations' },
  });
  releaseSlow();
  await slowRequest;
  await window.testTransport().api.verify(two.id);
  const afterSlow = authSeen.filter(entry => entry.path.endsWith('/thumbnail_url')).at(-1);
  assert.equal(afterSlow.auth, 'Bearer v3');
  window.testCache.accessWrites.clear();
});

test('시작 실패한 채팅 캐시는 앱 요청마다 다시 시작하지 않고 메뉴 열기·토큰 회전·다른 채팅·다른 계정에서만 다시 시도한다', async () => {
  let starts = 0;
  let shouldFail = true;
  const session = new ChatCacheSession({
    storage: stateStorage(),
    start: async () => { starts++; if (shouldFail) throw new Error('Reference cache startup failed'); },
    cancel: () => {},
  });
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  session.route('https://chatgpt.com/c/chat-a');
  session.begin();
  session.credentials({ key: 'k1', authorization: 'Bearer expired', headers: new Headers() });
  await flush();
  assert.equal(starts, 1);
  assert.equal(session.running, false);
  for (let i = 0; i < 5; i++) {
    session.credentials({ key: 'k1', authorization: 'Bearer expired', headers: new Headers() });
    await flush();
  }
  assert.equal(starts, 1, 'app requests with the same failed token must not restart a failed start');
  session.credentials({ key: 'k1', authorization: 'Bearer rotated', headers: new Headers() });
  await flush();
  assert.equal(starts, 2, 'rotating Authorization on the same account/chat must retry');
  session.suspend();
  session.begin();
  await flush();
  assert.equal(starts, 3, 'opening the menu retries');
  session.route('https://chatgpt.com/c/chat-b');
  await flush();
  session.route('https://chatgpt.com/c/chat-a');
  await flush();
  assert.equal(starts, 4, 'returning from chat-b to chat-a via route() must retry without begin()');
  session.credentials({ key: 'k2', authorization: 'Bearer k2', headers: new Headers() });
  await flush();
  assert.equal(starts, 5, 'another account retries');
  session.credentials({ key: 'k1', authorization: 'Bearer rotated', headers: new Headers() });
  await flush();
  assert.equal(starts, 6, 'returning to k1 after k2 must retry without being blocked by prior failedStart');
  shouldFail = false;
  session.route('https://chatgpt.com/c/chat-b'); session.begin(); await flush();
  assert.equal(starts, 7, 'successful start clears failedStart');
  session.suspend();
  session.resume();
  await flush();
  assert.equal(starts, 8, 'after a successful start, resuming on suspend/resume is not blocked');
});

test('다른 저장 작업에 밀린(superseded) 큰 미리보기는 닫지 않고 그 작업이 저장한 이미지를 보여준다', async () => {
  const shown = [];
  let gets = 0;
  const preview = new HoverPreview({
    cache: {
      get: async () => (gets++ === 0 ? null : 'blob:stored'),
      put: async () => { throw new DOMException('Preview superseded', 'AbortError'); },
    },
    load: async () => new Blob(['image'], { type: 'image/png' }),
    current: () => true,
    delay: 0,
    show: state => shown.push(state.status + ':' + state.url),
    hide: () => {},
  });
  preview.open('k', ref('one'), { row: {} });
  await until(() => shown.includes('ready:blob:stored'), 'superseded preview was not shown');
  assert.ok(preview.target, 'preview stays open');
  preview.close();

  // Production path: HoverPreview WITH resolve + real PersistentPreviewCache while a slower background store() is still resizing.
  let releaseBg, bgPromise, bgStarted = false;
  const bgGate = new Promise(resolve => { releaseBg = resolve; });
  const h = diskPreviewHarness({
    resize: async blob => {
      const label = await blob.text();
      if (label === 'fg') {
        bgStarted = true;
        bgPromise = h.cache.store(h.key('one'), new Blob(['bg'], { type: 'image/png' }));
      } else if (label === 'bg') {
        await bgGate;
      }
      return { blob, width: 100, height: 100 };
    },
  });
  const realShown = [];
  let realHides = 0;
  const realPreview = new HoverPreview({
    cache: h.cache,
    load: async () => new Blob(['fg'], { type: 'image/png' }),
    resolve: async (key, reference, signal) => {
      const cached = await h.cache.get(key, signal);
      if (cached) return cached;
      return h.cache.put(key, new Blob(['fg'], { type: 'image/png' }), undefined, signal);
    },
    current: () => true,
    delay: 0,
    show: state => realShown.push(`${state.status}:${state.url}`),
    hide: () => realHides++,
  });
  realPreview.open(h.key('one'), ref('one'), { row: {} });
  await until(() => bgStarted, 'concurrent store() did not start');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(realHides, 1, 'superseded HoverPreview must wait on in-flight store() rather than closing immediately');
  assert.ok(realPreview.target, 'preview target stays open while waiting for in-flight writer');
  releaseBg();
  await (await bgPromise).committed;
  await until(() => realShown.some(entry => entry.startsWith('ready:blob:')),
    'HoverPreview with resolve did not display stored image from slower concurrent store()');
  assert.equal(realHides, 1);
  realPreview.close();

  // Read-only context (context.stored set) must not recover from hover cache on AbortError.
  let roGets = 0;
  const roPreview = new HoverPreview({
    cache: { get: async () => { roGets++; return 'blob:unexpected'; } },
    load: async () => new Blob(['fg'], { type: 'image/png' }),
    resolve: async () => { throw new DOMException('Aborted', 'AbortError'); },
    current: () => true,
    delay: 0,
    show: () => {},
    hide: () => {},
  });
  roPreview.open('k', ref('one'), { row: {}, stored: 'blob:ro' });
  await until(() => roPreview.target === null, 'read-only stored preview must close on AbortError');
  assert.equal(roGets, 0, 'read-only context.stored must not call cache.get on AbortError');
  h.cache.clear();
});

test('H3: 10개 지원 로케일 참조 버튼을 모두 인식하고 lastButton 없이도 React fiber로 메뉴를 마운트한다', async () => {
  const supported = [
    ['사용된 참고 자료 1개 보기', '참고 자료 2개 보기', '참고 이미지 추가'],
    ['Show the 1 reference used', 'View 2 references', 'Add reference image'],
    ['使用した参照画像を表示', '利用中の参照資料2件を見る', '参照画像を追加'],
    ['显示所用的 1 张参考图', '查看 2 张参考图', '添加参考图'],
    ['顯示所用的 1 張參考圖片', '檢視 2 張參考圖', '新增參考圖片'],
    ['Mostrar una referencia utilizada', 'Ver 2 referencias', 'Añadir imagen de referencia'],
    ['Afficher une référence utilisée', 'Voir 2 références', 'Ajouter une image de référence'],
    ['Verwendete Referenz anzeigen', 'Die 2 verwendeten Referenzen anzeigen (2)', 'Referenzbild hinzufügen'],
    ['Mostrar uma referência usada', 'Ver 2 referências', 'Adicionar imagem de referência'],
    ['Показать 1 референс', 'Посмотреть 2 референса', 'Добавить референс'],
  ];
  for (const [singular, plural, addLabel] of supported) {
    for (const label of [singular, plural]) {
      const btn = { getAttribute: () => label };
      assert.equal(referenceButton({ closest: () => btn }), btn, `should match: ${label}`);
    }
    const addBtn = { getAttribute: () => addLabel };
    assert.equal(referenceButton({ closest: () => addBtn }), null, `should exclude add button: ${addLabel}`);
  }
  for (const label of ['Show the reference used', 'Show the 2 references used', 'Mostrar 1 referencia usada',
    'Mostrar la referencia utilizada', 'Mostrar las 2 referencias utilizadas', 'Mostrar 1 referência usada',
    'Afficher la référence utilisée', 'Afficher les 2 références utilisées', 'Die verwendete Referenz anzeigen',
    'Die 2 verwendeten Referenzen anzeigen', '2 Referenzen anzeigen', 'Показать 1 использованный референс']) {
    const btn = { getAttribute: () => label };
    assert.equal(referenceButton({ closest: () => btn }), btn, `should match official form: ${label}`);
  }
  for (const label of ['Preview references', 'Review references', 'Remove the reference used', 'Hide references used',
    'Delete 2 references used', '사용된 참고 자료 삭제', '참고 이미지 보관함 열기', 'Show references in library',
    'Mostrar referencias', 'Mostrar referências', 'Afficher les références', 'Referenzen anzeigen', 'Показать референсы',
    '使用した参照画像を削除', 'Referenzbilder in der Bibliothek anzeigen', 'Показать библиотеку референсов']) {
    const btn = { getAttribute: () => label };
    assert.equal(referenceButton({ closest: () => btn }), null, `should not match: ${label}`);
  }

  // Fiber-based menu detection without lastButton.
  const dom = createDomStub();
  const providerFiber = { memoizedProps: { cacheKey: 'account', items: [], onRecreate() {} }, return: null };
  const rowNode = new dom.StubElement('div');
  rowNode.setAttribute('role', 'menuitem');
  rowNode.append('one');
  rowNode.__reactFiber$test = { key: 'AccountUserId_user~refimage_one', return: providerFiber };
  const menuNode = new dom.StubElement('div');
  menuNode.setAttribute('role', 'menu');
  menuNode.append(rowNode);
  // A menu under the same reference provider without reference rows (for example the image's own actions) stays native,
  // even when a catalog reference shares its row label ("Share").
  const actionRow = new dom.StubElement('div');
  actionRow.setAttribute('role', 'menuitem');
  actionRow.append('Share');
  actionRow.__reactFiber$test = { key: 'share', return: providerFiber };
  const actionMenu = new dom.StubElement('div');
  actionMenu.setAttribute('role', 'menu');
  actionMenu.append(actionRow);

  assert.equal(rowFiberInfo(rowNode).referenceId, 'AccountUserId_user~refimage_one');
  assert.equal(isLibraryMenuItem(rowNode), true);

  let requestedCatalog = 0;
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const shareRef = { ...ref('share'), id: 'AccountUserId_user~refimage_share', entity_name: 'Share' };
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/fiber-menu',
    document: { ...dom.document, querySelectorAll: s => (s === '[role="menu"]' ? [actionMenu, menuNode] : []) },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    getComputedStyle: dom.getComputedStyle,
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
      if (url.pathname.endsWith('/reference-images')) {
        requestedCatalog += 1;
        return new Response(JSON.stringify({ items: [one, shareRef], next_cursor: null }));
      }
      if (url.pathname.endsWith('/thumbnail_url')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-2));
        const fileId = id.endsWith('share') ? 'file_share' : 'file_one';
        return new Response(JSON.stringify({ thumbnail_url: `https://chatgpt.com/backend-api/estuary/content?id=${fileId}` }));
      }
      if (url.pathname.endsWith('/estuary/content')) return new Response('valid-image', { headers: { 'Content-Type': 'image/png' } });
      throw new Error(`Unexpected ${url.pathname}`);
    },
    indexedDB: mockDatabase(),
    Blob,
    innerWidth: 1280,
    innerHeight: 1000,
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    window: () => ({
      localStorage: stateStorage(),
      history: { pushState() {}, replaceState() {} },
    }),
    expose: ['window.testMenuController = menuController;', 'window.testCache = thumbnailCache;'],
  });
  await window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer test', 'ChatGPT-Account-ID': 'account' },
  });
  window.testMenuController.updateMenus();
  assert.equal(window.__referenceMenuFastStatus().menuCount, 1, 'menu must mount via React fiber without lastButton');
  assert.ok(menuNode.querySelectorAll('div').length >= 1, 'search controls mounted onto menu');
  await until(() => requestedCatalog >= 1 && window.__referenceMenuFastStatus().cacheChat.running,
    'uncontrolled fiber menu must trigger refreshOnOpen');
  // Re-run updateMenus after catalog indexing ("Share" is now in referenceIndex): actionMenu with React fiber must remain untouched.
  window.testMenuController.updateMenus();
  assert.equal(window.__referenceMenuFastStatus().menuCount, 1, 'React menu with Share row must not be mounted by name fallback');
  assert.equal(actionMenu.querySelectorAll('input').length, 0);
  window.testCache.accessWrites.clear();
});

test('M1: 썸네일 503 일시 실패 시 재시도 전에 대기 중인 원본 요청을 완료하지 않고 최종 결과로 완료한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  let attempt = 0;
  let releaseSecond;
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const h = cacheWorkerHarness({
    pages: new Map([[null, { items: [one], next_cursor: null }]]),
    visible: ['file_one'],
    image: async () => {
      attempt += 1;
      if (attempt === 1) return new Response('temporary-error', { status: 503 });
      await secondGate;
      return new Response('valid-image', { headers: { 'Content-Type': 'image/png' } });
    },
  });
  await h.login();
  await h.open();
  await until(() => attempt === 1 && h.status().scopeReady, 'first thumbnail attempt did not run');

  // Attach a mounted menu row matching file_one while the retry is pending.
  const dom = createDomStub();
  const row = new dom.StubElement('div');
  const menu = new dom.StubElement('div');
  menu.append(row);
  h.menus.set(menu, {
    menu, rows: [row], filteredRows: [row],
    references: new Map([[row, one]]),
    rowsByFile: new Map([['file_one', new Set([row])]]),
    status: {}, matched: 1,
  });

  // Trigger a second failure-recovery cycle via direct waitForMenuImage while queueThumbnail runs.
  let settledBeforeRetry = false;
  const waitingPromise = h.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_one').then(res => {
    settledBeforeRetry = true;
    return res;
  });
  // Allow first 503 retryPause (~300ms) partially, verifying native request wasn't settled with 503.
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(settledBeforeRetry, false, '503 on first attempt must not settle waiting native request prematurely');
  releaseSecond();
  const nativeResponse = await waitingPromise;
  assert.equal(nativeResponse.status, 200);
  assert.equal(await nativeResponse.text(), 'valid-image');

  // Also test terminal 404 settles instead of hanging.
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const h404 = cacheWorkerHarness({
    pages: new Map([[null, { items: [two], next_cursor: null }]]),
    visible: ['file_two'],
    image: () => new Response('missing', { status: 404 }),
  });
  const row2 = new dom.StubElement('div');
  const menu2 = new dom.StubElement('div');
  menu2.append(row2);
  await h404.login();
  await h404.open();
  h404.menus.set(menu2, {
    menu: menu2, rows: [row2], filteredRows: [row2],
    references: new Map([[row2, two]]),
    rowsByFile: new Map([['file_two', new Set([row2])]]),
    status: {}, matched: 1,
  });
  const failedRes = await h404.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_two');
  assert.equal(failedRes.status, 404);
  h.cache.accessWrites.clear();
  h404.cache.accessWrites.clear();
});

test('M2: 비캐싱 화면의 참조 메뉴는 읽기 전용 상태줄·저장 썸네일·저장 큰 미리보기를 표시한다', async () => {
  const dom = createDomStub({ hidden: true });
  const items = ['one', 'two'].map(name => ({ ...ref(name), id: `AccountUserId_user~refimage_${name}` }));
  const makeRow = name => {
    const row = new dom.StubElement('div');
    row.setAttribute('role', 'menuitem');
    const slot = new dom.StubElement('span');
    slot.setAttribute('data-leading-icon-slot', 'menu');
    row.append(slot, name);
    return row;
  };
  const row1 = makeRow('one');
  const row2 = makeRow('two');
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  menu.append(row1, row2);

  const database = mockDatabase();
  const calls = { metadata: 0, lookups: 0, images: 0 };
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/space/file/libfile_x',
    document: {
      ...dom.document,
      querySelectorAll: selector => (selector === '[role="menu"]' ? [menu] : []),
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    getComputedStyle: dom.getComputedStyle,
    innerWidth: 1280,
    innerHeight: 1000,
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
      if (url.pathname.endsWith('/reference-images')) { calls.metadata++; return new Response(JSON.stringify({ items, next_cursor: null })); }
      if (url.pathname.endsWith('/thumbnail_url')) { calls.lookups++; return new Response('{}', { status: 500 }); }
      if (url.pathname.endsWith('/estuary/content')) { calls.images++; return new Response('', { status: 500 }); }
      throw new Error(`Unexpected ${url.pathname}`);
    },
    indexedDB: database,
    Blob,
    window: () => ({
      localStorage: stateStorage(),
      history: { pushState() {}, replaceState() {} },
    }),
    expose: ['window.testMenuController = menuController;', 'window.testMenus = mountedMenus;', 'window.testCache = thumbnailCache;'],
  });
  await new Promise(resolve => setImmediate(resolve));
  const scope = seedCatalog(database, items, { account: 'account', identity: 'initial-user', ageMinutes: 60 });
  const thumbKey = JSON.stringify([scope, 'file_one']);
  const thumbDataUrl = 'data:image/webp;base64,cmVhZG9ubHk=';
  database.stores.get('thumbnails').set(thumbKey, {
    key: thumbKey, savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000, dataUrl: thumbDataUrl,
  });
  const prevKey = JSON.stringify([scope, items[0].id, items[0].asset_pointer, items[0].thumbnail_asset_pointer]);
  database.stores.get('previews').set(prevKey, {
    key: prevKey, scope, savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000,
    blob: new Blob(['stored-preview'], { type: 'image/webp' }),
  });

  await window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer test', 'ChatGPT-Account-ID': 'account' },
  });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'identity not ready');
  await window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', {
    headers: { 'ChatGPT-Account-ID': 'account' },
  });
  assert.equal(window.__referenceMenuFastStatus().storedCatalogServes, 1);

  window.testMenuController.updateMenus();
  const state = window.testMenus.get(menu);
  assert.ok(state, 'read-only menu must mount controls');
  const statusText = state.status.textContent;
  assert.match(statusText, /☷ 2/);
  assert.doesNotMatch(statusText, /0 \/ \?/);
  assert.doesNotMatch(statusText, /…/);

  await until(() => row1.querySelector('[data-ref-fast-thumbnail]')?.src === thumbDataUrl,
    'read-only row did not receive stored thumbnail');
  assert.equal(calls.images, 0);
  assert.equal(calls.lookups, 0);
  assert.equal(window.testCache.accessWrites.pending.size, 0, 'read-only paint must not enqueue accessWrites');

  window.testMenuController.previewRow(state, row1);
  await until(() => window.testMenuController.previewPanel && !window.testMenuController.previewPanel.box.hidden &&
    /^blob:/.test(window.testMenuController.previewPanel.image.src || ''),
    'read-only hover preview did not open from disk');
  assert.equal(calls.images, 0);
  assert.equal(window.testCache.accessWrites.pending.size, 0);
});

test('M3: 동명 참조는 React fiber ID로 구분하고 편집 항목·높이 0 숨김 행을 제외한다', () => {
  const index = new ReferenceIndex();
  const a = { ...ref('a'), id: 'AccountUserId_user~refimage_a', entity_name: 'dup.png', asset_pointer: 'sediment://file_a' };
  const b = { ...ref('b'), id: 'AccountUserId_user~refimage_b', entity_name: 'dup.png', asset_pointer: 'sediment://file_b' };
  index.apply([a, b], true);

  const ids = new Map();
  const rows = new MenuRows(index, row => [row.label], row => ids.get(row) || null);
  const state = { menu: { getBoundingClientRect: () => ({ top: 0, bottom: 300 }) } };
  rows.init(state);

  const mkRow = (label, id, rect) => {
    const r = {
      label, isConnected: true, hidden: false,
      classList: { add() {} }, getAttribute: () => label,
      getBoundingClientRect: () => rect,
    };
    if (id) ids.set(r, id);
    return r;
  };
  const zeroBefore = mkRow('dup.png', a.id, { top: 0, bottom: 0, height: 0 });
  const vis1 = mkRow('dup.png', a.id, { top: 20, bottom: 50, height: 30 });
  const zeroMid = mkRow('dup.png', b.id, { top: 0, bottom: 0, height: 0 });
  const vis2 = mkRow('dup.png', b.id, { top: 60, bottom: 90, height: 30 });
  const below = mkRow('below', null, { top: 1200, bottom: 1230, height: 30 });

  rows.sync(state, [zeroBefore, vis1, zeroMid, vis2, below]);
  rows.filter(state, '');
  assert.equal(state.references.get(vis1), a);
  assert.equal(state.references.get(vis2), b);
  assert.ok(state.rowsByFile.get('file_a')?.has(vis1));
  assert.ok(state.rowsByFile.get('file_b')?.has(vis2));
  assert.deepEqual(rows.visible(state, 1000), [vis1, vis2], 'zero-rect rows must be skipped cleanly');

  // isLibraryMenuItem: plain mock without React fiber passes; used-reference edit item and non-library item are excluded.
  assert.equal(isLibraryMenuItem({}), true);
  const provider = {
    memoizedProps: {
      cacheKey: 'account',
      items: [{ reference_image_id: 'AccountUserId_user~refimage_used' }],
      onRecreate() {},
    },
    return: null,
  };
  assert.equal(isLibraryMenuItem({ __reactFiber$x: { key: 'AccountUserId_user~refimage_lib', return: provider } }), true);
  assert.equal(isLibraryMenuItem({ __reactFiber$x: { key: 'AccountUserId_user~refimage_used', return: provider } }), false);
  assert.equal(isLibraryMenuItem({ __reactFiber$x: { key: 'other-menu-item', return: provider } }), false);
});

test('M4: AccessWriteBatch의 flush·clear 동시 호출과 PersistentPreviewCache.clear·HoverPreview AbortError를 정리한다', async () => {
  const writes = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let call = 0;
  const batch = new AccessWriteBatch(async entries => {
    call += 1;
    writes.push(new Map(entries));
    if (call === 1) await firstGate;
  }, { delay: 5000, size: 100, interval: 60000 });

  batch.touch('k1', 100000);
  const firstFlush = batch.flush();
  batch.clear();
  assert.equal(batch.pending.size, 0);
  assert.equal(batch.written.size, 0);
  releaseFirst();
  await firstFlush;
  assert.equal(writes.length, 1);
  assert.equal(writes[0].get('k1'), 100000, 'snapshotted batch must still finish writing');
  assert.equal(batch.written.size, 0, 'cleared generation must not repopulate written map');

  // Chained second flush waits for active flush.
  writes.length = 0;
  call = 0;
  let releaseSecond;
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  batch.write = async entries => {
    call += 1;
    writes.push(new Map(entries));
    if (call === 1) await secondGate;
  };
  batch.touch('a', 200000);
  const p1 = batch.flush();
  await Promise.resolve();
  assert.equal(writes.length, 1);
  batch.touch('b', 300000);
  const p2 = batch.flush();
  await Promise.resolve();
  assert.equal(writes.length, 1, 'second flush must wait until first finishes');
  releaseSecond();
  await Promise.all([p1, p2]);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].get('b'), 300000);
  batch.clear();

  // PersistentPreviewCache.clear() clears accessWrites.
  const database = mockDatabase();
  const pCache = new PersistentPreviewCache({
    get: async () => null,
    put: async () => {},
    delete: async () => {},
    request: async () => [],
  }, { scope: () => 'scope-a' });
  pCache.accessWrites.touch('p1', 100000);
  pCache.clear();
  assert.equal(pCache.accessWrites.pending.size, 0);
  assert.equal(pCache.accessWrites.written.size, 0);

  // HoverPreview AbortError closes preview and invokes hide().
  let hiddenCount = 0;
  const hp = new HoverPreview({
    load: async () => { throw new DOMException('Aborted', 'AbortError'); },
    show: () => {},
    hide: () => { hiddenCount += 1; },
    current: () => true,
    delay: 0,
  });
  hp.open('k', ref('one'), { row: {} });
  await until(() => hp.target === null, 'HoverPreview did not close after AbortError');
  assert.ok(hiddenCount >= 2);
});

test('M5: saveThumbnail은 대소문자 무관 Content-Type을 허용하고 validThumbnail 불합격 데이터는 저장하지 않는다', async () => {
  const database = mockDatabase();
  let returnOversized = false;
  const { window } = loadRuntime({
    fetch: async () => new Response('{}'),
    indexedDB: database,
    Blob,
    innerHeight: 1000,
    document: {
      createElement: () => ({
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => (returnOversized ? 'data:image/png;base64,' + 'A'.repeat(33000) : 'data:image/webp;base64,YWJj'),
      }),
    },
    createImageBitmap: async () => ({ width: 96, height: 96, close() {} }),
    window: () => ({ localStorage: stateStorage() }),
    expose: ['window.testCache = thumbnailCache;', 'window.testSetScope = s => { activeScope = s; };'],
  });
  await new Promise(resolve => setImmediate(resolve));
  window.testSetScope('scope-m5');
  await window.testCache.saveThumbnail('scope-m5', 'file_mixed',
    new Response('img', { status: 200, headers: { 'Content-Type': 'Image/PNG' } }));
  assert.equal(database.stores.get('thumbnails').size, 1, 'mixed-case image MIME must be saved');

  returnOversized = true;
  await window.testCache.saveThumbnail('scope-m5', 'file_big',
    new Response('img', { status: 200, headers: { 'Content-Type': 'image/png' } }));
  assert.equal(database.stores.get('thumbnails').size, 1, 'oversized dataUrl must be rejected before IndexedDB write');
  window.testCache.accessWrites.clear();
});

test('유저스크립트 @version 메타데이터와 진단 상태 version이 일치한다', () => {
  const source = fs.readFileSync(require.resolve('./chatgpt-reference-menu.user.js'), 'utf8');
  const metaVersion = source.match(/\/\/ @version\s+(\S+)/)?.[1];
  const statusVersion = source.match(/__referenceMenuFastStatus[\s\S]{0,300}\bversion:\s*(['"])([^'"]+)\1/)?.[2];
  assert.ok(metaVersion, '@version metadata missing');
  assert.equal(statusVersion, metaVersion, 'runtime status version must match @version');
  assert.equal(metaVersion, '1.0.5');
});

test('L1/L2 및 미테스트 경로: @ 아이콘 스케일 보정·새 채팅 미리보기·window.module 공존·가시성 타이머·캐시 정리', async () => {
  // 1. ComposerMentions scale compensation + stored large preview + window.module coexistence.
  const dom = createDomStub({ hidden: true });
  const row = new dom.StubElement('button');
  row.setAttribute('data-list-navigation-item', '');
  row.setAttribute('aria-current', 'true');
  row.offsetWidth = 20;
  row.offsetHeight = 20;
  row._rect = { left: 100, top: 200, right: 110, bottom: 210, width: 10, height: 10 }; // CSS transform: scale(0.5)
  const slot = new dom.StubElement('span');
  slot._rect = { left: 102, top: 202, right: 110, bottom: 210, width: 8, height: 8 };
  const appImg = new dom.StubElement('img');
  appImg._rect = { left: 102, top: 202, right: 110, bottom: 210, width: 8, height: 8 };
  slot.append(appImg);
  row.append(slot, 'one');

  const refId = 'AccountUserId_user~refimage_one';
  const pointers = { assetPointer: 'sediment://file_one', thumbnailAssetPointer: null };
  row.__reactFiber$x = { key: `reference-image:${refId}`, child: { memoizedProps: pointers, child: null, sibling: null }, return: null };

  const section = new dom.StubElement('div');
  section.setAttribute('data-mention-section-id', 'reference-images');
  section.append(row);

  const database = mockDatabase();
  const intervals = new Map();
  let nextIntervalId = 1;
  const winListeners = new Map();

  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/',
    document: {
      ...dom.document,
      querySelectorAll: selector => {
        if (selector.includes('[data-list-navigation-item]')) return [row];
        if (selector.includes('data-mention-section-id')) return [section];
        return [];
      },
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    KeyboardEvent: class KeyboardEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: database,
    Blob,
    innerWidth: 1280,
    innerHeight: 1000,
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
      throw new Error(`Unexpected network call: ${url.pathname}`);
    },
    window: () => ({
      module: { exports: { sentinel: true } }, // Must not abort browser runtime initialization.
      localStorage: stateStorage(),
      setInterval: fn => { const id = nextIntervalId++; intervals.set(id, fn); return id; },
      clearInterval: id => { intervals.delete(id); },
      addEventListener: (type, fn) => {
        const set = winListeners.get(type) || new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      history: { pushState() {}, replaceState() {} },
    }),
    expose: ['window.testMentions = composerMentions;', 'window.testHover = hoverPreview;',
      'window.testConfig = CONFIG;', 'window.testStorage = storage;', 'window.testCache = thumbnailCache;',
      'window.testScope = s => { activeScope = s; };', 'window.testDoc = document;'],
  });

  assert.equal(typeof window.__referenceMenuFastStatus, 'function', 'window.module.exports must not disable browser runtime');
  assert.deepEqual(window.module.exports, { sentinel: true });
  assert.equal(intervals.size, 0, 'route timer must stay paused while document is hidden');

  // Toggle visibility and pagehide/pageshow.
  window.testDoc.hidden = false;
  dom.document.emit('visibilitychange');
  assert.equal(intervals.size, 1, 'route timer starts when visible');
  for (const fn of winListeners.get('pagehide') || []) fn();
  assert.equal(intervals.size, 0, 'route timer stops on pagehide');
  for (const fn of winListeners.get('pageshow') || []) fn();
  assert.equal(intervals.size, 1, 'route timer resumes on pageshow when visible');
  window.testDoc.hidden = true;
  dom.document.emit('visibilitychange');
  assert.equal(intervals.size, 0, 'route timer stops when hidden again');

  // Seed stored catalog + thumbnail + large preview for AccountUserId_user + account.
  await new Promise(resolve => setImmediate(resolve));
  const scope = seedCatalog(database, [{ ...ref('one'), id: refId }], { account: 'account', identity: 'initial-user', ageMinutes: 1 });
  const thumbKey = JSON.stringify([scope, 'file_one']);
  const thumbDataUrl = 'data:image/webp;base64,bWVudGlvbg==';
  database.stores.get('thumbnails').set(thumbKey, {
    key: thumbKey, savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000, dataUrl: thumbDataUrl,
  });
  const prevKey = JSON.stringify([scope, refId, 'sediment://file_one', null]);
  database.stores.get('previews').set(prevKey, {
    key: prevKey, scope, savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000,
    blob: new Blob(['stored-mention-preview'], { type: 'image/webp' }),
  });

  await window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer test', 'ChatGPT-Account-ID': 'account' },
  });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'identity not ready');
  window.testMentions.paintIcons();
  await until(() => row.querySelector('[data-ref-fast-mention-icon]'), 'scaled @ suggestion icon overlay was not inserted');
  window.testMentions.sync();

  const overlay = row.querySelector('[data-ref-fast-mention-icon]');
  assert.ok(overlay, 'scaled @ suggestion icon overlay must be inserted');
  assert.equal(overlay.style.left, '4px');
  assert.equal(overlay.style.top, '4px');
  assert.equal(overlay.style.width, '16px');
  assert.equal(overlay.style.height, '16px');

  await until(() => /^blob:/.test(window.testHover.target?.context?.stored || ''),
    'new chat @ highlight did not open stored large preview');
  assert.equal(window.__referenceMenuFastStatus().cacheChat.running, false);
  window.testHover.close();

  // 2. Storage.prune + ThumbnailCache.pruneThumbnails (index cursor + expired + accessedAt eviction + protected preservation).
  const table = database.stores.get('thumbnails');
  table.clear();
  const expiredKey = JSON.stringify([scope, 'file_expired']);
  const oldKey = JSON.stringify([scope, 'file_old']);
  const keepKey = JSON.stringify([scope, 'file_keep']);
  const protectedKey = JSON.stringify([scope, 'file_protected']);
  const now = Date.now();
  table.set(expiredKey, { key: expiredKey, savedAt: now - 40 * 86400000, accessedAt: 5, dataUrl: thumbDataUrl });
  table.set(oldKey, { key: oldKey, savedAt: now - 1000, accessedAt: 10, dataUrl: thumbDataUrl });
  table.set(protectedKey, { key: protectedKey, savedAt: now - 1000, accessedAt: 20, dataUrl: thumbDataUrl });
  table.set(keepKey, { key: keepKey, savedAt: now - 1000, accessedAt: 30, dataUrl: thumbDataUrl });

  const removed = await window.testStorage.prune(new Set([protectedKey]), 2);
  assert.deepEqual([...removed], [expiredKey, oldKey]);
  assert.equal(table.has(expiredKey), false);
  assert.equal(table.has(oldKey), false);
  assert.equal(table.has(protectedKey), true);
  assert.equal(table.has(keepKey), true);

  // Also test pruneThumbnails updates memory cleanly.
  window.testScope(scope);
  table.set(expiredKey, { key: expiredKey, savedAt: now - 40 * 86400000, accessedAt: 5, dataUrl: thumbDataUrl });
  window.testCache.memory.set(expiredKey, table.get(expiredKey));
  await window.testCache.pruneThumbnails();
  assert.equal(window.testCache.memory.has(expiredKey), false);
  assert.equal(table.has(expiredKey), false);
  window.testCache.accessWrites.clear();
});

test('H2 후속: /me 401·쿠키 사용자 전환은 이전 자격 증명을 지워 느린 응답 복구를 막고, 카탈로그 초기화 중 회전된 토큰도 activeTransport에 반영한다', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  let meStatus = 200;
  let currentUser = 'user-1';
  let slowBeforeLogoutGate = null;
  let slowBeforeSwitchGate = null;
  let bootstrapGate = null;
  const listAuths = [];
  const database = mockDatabase();
  const makeFetch = () => async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
    if (url.pathname === '/backend-api/me') {
      return meStatus === 200 ? new Response(JSON.stringify({ id: currentUser })) : new Response('{}', { status: meStatus });
    }
    if (url.pathname === '/backend-api/conversations') {
      const auth = headers.get('Authorization');
      if (auth === 'Bearer u1-slow-logout' && slowBeforeLogoutGate) await slowBeforeLogoutGate;
      if (auth === 'Bearer u1-slow-switch' && slowBeforeSwitchGate) await slowBeforeSwitchGate;
      return new Response('{}', { status: 200 });
    }
    if (url.pathname.endsWith('/reference-images')) {
      const cursor = url.searchParams.get('cursor');
      listAuths.push({ cursor, auth: headers.get('Authorization') });
      if (cursor === null && bootstrapGate) await bootstrapGate;
      if (cursor === null) return new Response(JSON.stringify({ items: [one], next_cursor: 'p2' }));
      return new Response(JSON.stringify({ items: [two], next_cursor: null }));
    }
    if (url.pathname.endsWith('/thumbnail_url')) {
      listAuths.push({ path: 'thumbnail_url', auth: headers.get('Authorization') });
      const id = decodeURIComponent(url.pathname.split('/').at(-2));
      const fileId = id.endsWith('two') ? 'file_two' : 'file_one';
      return new Response(JSON.stringify({ thumbnail_url: `https://chatgpt.com/backend-api/estuary/content?id=${fileId}` }));
    }
    if (url.pathname.endsWith('/estuary/content')) return new Response('valid-image', { headers: { 'Content-Type': 'image/png' } });
    throw new Error(`Unexpected ${url.pathname}`);
  };

  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/test-h2-followup',
    fetch: makeFetch(),
    indexedDB: database,
    Blob,
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    document: {
      createElement: () => ({
        getContext: () => ({ drawImage() {} }),
        toBlob: cb => cb(new Blob(['scaled'], { type: 'image/webp' })),
        toDataURL: () => 'data:image/webp;base64,YWJj',
      }),
    },
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    expose: ['window.testCatalog = catalogController;', 'window.testCache = thumbnailCache;',
      'window.testTransport = () => activeTransport;',
      'window.testAuthState = () => ({ userId, account: requestContext?.account ?? null, auth: requestContext?.headers.get("Authorization") ?? null, sessionAuth: cacheSession.context?.authorization ?? null, sessionKey: cacheSession.context?.key ?? null });'],
  });

  // 1. Slow pre-logout GET finishing after /me 401 must not resurrect requestContext.
  await window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer u1-token', 'ChatGPT-Account-ID': 'acc-1' },
  });
  await until(() => window.testAuthState().auth === 'Bearer u1-token', 'initial user-1 login missing');
  let releaseLogoutSlow;
  slowBeforeLogoutGate = new Promise(resolve => { releaseLogoutSlow = resolve; });
  const slowLogoutReq = window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer u1-slow-logout', 'ChatGPT-Account-ID': 'acc-1' },
  });
  meStatus = 401;
  await window.fetch('https://chatgpt.com/backend-api/me');
  assert.equal(window.testAuthState().userId, null);
  assert.equal(window.testAuthState().auth, null);
  releaseLogoutSlow();
  await slowLogoutReq;
  assert.equal(window.testAuthState().auth, null, 'slow GET started before /me 401 must not restore requestContext');

  // 2. Cookie-only /me user switch must drop prior user's requestContext and ignore slow GET from prior user.
  meStatus = 200;
  currentUser = 'user-1';
  await window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer u1-token2', 'ChatGPT-Account-ID': 'acc-1' },
  });
  await until(() => window.testAuthState().userId === 'user-1' && window.testAuthState().auth === 'Bearer u1-token2',
    'user-1 re-login missing');
  let releaseSwitchSlow;
  slowBeforeSwitchGate = new Promise(resolve => { releaseSwitchSlow = resolve; });
  const slowSwitchReq = window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer u1-slow-switch', 'ChatGPT-Account-ID': 'acc-1' },
  });
  currentUser = 'user-2';
  await window.fetch('https://chatgpt.com/backend-api/me'); // Cookie-only: no Authorization header.
  await until(() => window.testAuthState().userId === 'user-2', 'cookie-only user switch did not update userId');
  assert.equal(window.testAuthState().auth, null, 'cookie-only user switch must clear prior user requestContext');
  assert.equal(window.testAuthState().sessionAuth, null, 'must not publish new userId paired with old Bearer token');
  releaseSwitchSlow();
  await slowSwitchReq;
  assert.equal(window.testAuthState().auth, null, 'slow GET started before user switch must not restore old token');

  // 3. Token rotation during bootstrapCatalog await updates activeTransport so page 2 and verification use the new token.
  await window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer u2-v1', 'ChatGPT-Account-ID': 'acc-2' },
  });
  let releaseBootstrap;
  bootstrapGate = new Promise(resolve => { releaseBootstrap = resolve; });
  window.testCatalog.refreshOnOpen();
  await until(() => listAuths.some(entry => entry.cursor === null && entry.auth === 'Bearer u2-v1'),
    'bootstrapCatalog did not send page 1');
  await window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer u2-v2-rotated', 'ChatGPT-Account-ID': 'acc-2' },
  });
  bootstrapGate = null;
  releaseBootstrap();
  await until(() => listAuths.some(entry => entry.cursor === 'p2'), 'page 2 did not run');
  const page2Auth = listAuths.find(entry => entry.cursor === 'p2');
  assert.equal(page2Auth.auth, 'Bearer u2-v2-rotated', 'page 2 must send token rotated during bootstrapCatalog await');
  await window.testTransport().api.verify(two.id);
  assert.equal(listAuths.at(-1).auth, 'Bearer u2-v2-rotated');

  // 4. Token rotation during serveStoredCatalog await updates activeTransport before refreshIfDue runs.
  const storedDb = mockDatabase();
  listAuths.length = 0;
  const second = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/test-h2-followup',
    fetch: makeFetch(),
    indexedDB: storedDb,
    Blob,
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    document: {
      createElement: () => ({
        getContext: () => ({ drawImage() {} }),
        toBlob: cb => cb(new Blob(['scaled'], { type: 'image/webp' })),
        toDataURL: () => 'data:image/webp;base64,YWJj',
      }),
    },
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    expose: ['window.testCatalog = catalogController;', 'window.testCache = thumbnailCache;',
      'window.testTransport = () => activeTransport;'],
  });
  await new Promise(resolve => setImmediate(resolve));
  const seededScope = seedCatalog(storedDb, [one, two], { account: 'acc-2', identity: 'user-2', ageMinutes: 60 });
  assert.ok(seededScope);
  await second.window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer u2-v2', 'ChatGPT-Account-ID': 'acc-2' },
  });
  await until(() => second.window.__referenceMenuFastStatus().identityReady, 'second runtime identity missing');
  let releaseStored, storedStarted = false;
  const storedGate = new Promise(resolve => { releaseStored = resolve; });
  const origCachedForAccount = second.window.testCatalog.cachedForAccount.bind(second.window.testCatalog);
  second.window.testCatalog.cachedForAccount = async (...args) => {
    storedStarted = true;
    await storedGate;
    return origCachedForAccount(...args);
  };
  second.window.testCatalog.refreshOnOpen();
  await until(() => storedStarted, 'serveStoredCatalog did not enter cachedForAccount');
  await second.window.fetch('https://chatgpt.com/backend-api/conversations', {
    headers: { Authorization: 'Bearer u2-v3-stored', 'ChatGPT-Account-ID': 'acc-2' },
  });
  releaseStored();
  await until(() => listAuths.some(entry => entry.cursor === null), 'serveStoredCatalog refreshIfDue did not fetch');
  assert.equal(listAuths.find(entry => entry.cursor === null).auth, 'Bearer u2-v3-stored',
    'serveStoredCatalog must sync token rotated while reading stored catalog');
  window.testCache.accessWrites.clear();
  second.window.testCache.accessWrites.clear();
});

test('M2 후속: readOnlySnapshot은 개인 계정 로그인·로그아웃 전환 시 같은 items 배열이어도 스코프를 갱신한다', async () => {
  const dom = createDomStub({ hidden: true });
  const items = [{ ...ref('one'), id: 'AccountUserId_owner~refimage_one' }];
  const providerFiber = {
    memoizedProps: { cacheKey: 'personal-cache', items: [], onRecreate() {} },
    updateQueue: {
      memoCache: {
        data: [[{
          get() {},
          query: true,
          queryClient: {
            getQueryCache: () => ({
              findAll: () => [{ queryKey: ['chatgpt-reference-images', 'personal-user', 'personal-cache'], state: { data: items }, options: {} }],
            }),
          },
        }]],
      },
    },
    return: null,
  };
  const menuItem = new dom.StubElement('div');
  menuItem.setAttribute('role', 'menuitem');
  menuItem.append('Ref one');
  menuItem.__reactFiber$test = { key: items[0].id, return: providerFiber };
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  menu.append(menuItem);

  let meStatus = 200;
  const database = mockDatabase();
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/space/file/libfile_x',
    document: dom.document,
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    getComputedStyle: dom.getComputedStyle,
    indexedDB: database,
    Blob,
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') {
        return meStatus === 200 ? new Response(JSON.stringify({ id: 'personal-user' })) : new Response('{}', { status: meStatus });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    expose: ['window.testMenuController = menuController;'],
  });

  // 1. Before login (personal account: account === null, requestContext === null).
  await new Promise(resolve => setImmediate(resolve));
  const ownerScope = JSON.stringify(['AccountUserId_owner', 'server-verified']);
  database.stores.get('catalogs').set(ownerScope, {
    key: ownerScope, savedAt: Date.now() - 60 * 1000, identity: 'personal-user',
    pages: [{ cursor: null, items, next_cursor: null }],
  });
  const beforeLogin = window.testMenuController.readOnlySnapshot({ menu });
  assert.ok(beforeLogin);
  assert.equal(beforeLogin.scope, null, 'unauthenticated personal account snapshot must have null scope');

  // 2. Log in with personal account (no ChatGPT-Account-ID header -> account remains null), reusing same items array.
  await window.fetch('https://chatgpt.com/backend-api/me', {
    headers: { Authorization: 'Bearer personal-1' },
  });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'personal login did not settle');
  await until(() => window.testMenuController.readOnlySnapshot({ menu })?.scope, 'verified owner did not hydrate');
  const afterLogin = window.testMenuController.readOnlySnapshot({ menu });
  assert.equal(afterLogin.scope, JSON.stringify(['AccountUserId_owner', 'server-verified']),
    'same items array must rebuild snapshot with non-null scope after personal-account login');
  assert.equal(window.testMenuController.readOnlySnapshot({ menu }), afterLogin,
    'unchanged auth state reuses memoized snapshot');

  // 3. Logout (/me 401) must clear scope even when items array reference is unchanged.
  meStatus = 401;
  await window.fetch('https://chatgpt.com/backend-api/me');
  const afterLogout = window.testMenuController.readOnlySnapshot({ menu });
  assert.equal(afterLogout.scope, null,
    'same items array must drop scope after /me 401 logout');
});

test('수동 새로고침은 이미 저장된 이미지는 건너뛰고 실패한 작은 썸네일·큰 미리보기를 세션당 한 번씩만 다시 시도한다', async () => {
  const refId = name => ({ ...ref(name), id: `AccountUserId_user~refimage_${name}` });
  const one = refId('one'), two = refId('two'), three = refId('three');
  let twoOk = false;
  let holdTail = false;
  let tailGate = null;
  const h = cacheWorkerHarness({
    pages: new Map([
      [null, { items: [one, two], next_cursor: 'tail' }],
      ['tail', { items: [three], next_cursor: null }],
    ]),
    request: cursor => {
      if (cursor === 'tail' && holdTail) {
        return new Promise(resolve => {
          tailGate = () => resolve(new Response(JSON.stringify({ items: [three], next_cursor: null })));
        });
      }
      return Promise.resolve(new Response(JSON.stringify(cursor === 'tail'
        ? { items: [three], next_cursor: null }
        : { items: [one, two], next_cursor: 'tail' })));
    },
    image: id => id === 'file_two' && !twoOk
      ? new Response('missing', { status: 404 })
      : new Response('valid-image', { headers: { 'Content-Type': 'image/png' } }),
  });

  const state = { status: {}, input: { value: '' } };
  try {
    await h.open();
    await h.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?cursor=tail', {
      headers: { 'ChatGPT-Account-ID': 'account' },
    });
    await until(() =>
      !h.status().backgroundCatalogRefreshes &&
      h.status().thumbnailProgress.total === 3 &&
      h.status().thumbnailProgress.pending === 0 &&
      h.status().previewProgress.total === 3 &&
      h.status().previewProgress.pending === 0 &&
      h.status().previewTasks === 0 &&
      h.status().activeDownloads === 0,
    'initial multi-page cache did not settle');

    assert.deepEqual({ ...h.status().thumbnailProgress }, {
      total: 3, discovered: 3, ready: 2, failed: 1, pending: 0, complete: false,
    });
    assert.deepEqual({ ...h.status().previewProgress }, {
      total: 3, discovered: 3, ready: 2, failed: 1, pending: 0, complete: false,
    });

    const countFile = file => h.calls.images.filter(id => id === file).length;
    const countLookup = id => h.calls.lookups.filter(seen => seen === id).length;
    const oneDownloads = countFile('file_one'), threeDownloads = countFile('file_three');
    const oneLookups = countLookup(one.id), threeLookups = countLookup(three.id);
    const scope = [...h.catalog.records.keys()][0];

    // Automatic 30-minute refresh (restart: false) must preserve ready items and skip previously failed images.
    h.catalog.records.get(scope).savedAt = Date.now() - 31 * 60 * 1000;
    const metaBeforeAuto = h.calls.metadata.length;
    const twoBeforeAuto = countFile('file_two');
    twoOk = true;
    h.catalog.refreshOnOpen();
    await until(() => h.calls.metadata.length >= metaBeforeAuto + 2 && !h.status().backgroundCatalogRefreshes,
      '30-minute auto refresh did not finish');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(countFile('file_two'), twoBeforeAuto, 'auto refresh must not retry failed images');
    assert.equal(h.status().thumbnailProgress.failed, 1);
    assert.equal(h.status().previewProgress.failed, 1);
    assert.equal(countFile('file_one'), oneDownloads);
    assert.equal(countFile('file_three'), threeDownloads);
    assert.equal(countLookup(one.id), oneLookups);
    assert.equal(countLookup(three.id), threeLookups);

    // Manual refresh retries each failed thumbnail/preview at most once per session (onPage vs onComplete).
    twoOk = false;
    holdTail = true;
    const twoBeforeFirstManual = countFile('file_two');
    h.menuController.refreshList(state);
    await until(() =>
      tailGate &&
      countFile('file_two') > twoBeforeFirstManual &&
      h.status().thumbnailProgress.failed === 1 &&
      h.status().previewProgress.failed === 1 &&
      h.status().previewTasks === 0 &&
      h.status().activeDownloads === 0 &&
      h.status().backgroundQueued === 0,
    'page 1 retry during held manual refresh did not settle');

    const twoDownloadsAfterPage1 = countFile('file_two');
    const twoLookupsAfterPage1 = countLookup(two.id);
    twoOk = true;
    holdTail = false;
    tailGate();
    await until(() => !h.status().backgroundCatalogRefreshes, 'held manual refresh did not complete');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(countFile('file_two'), twoDownloadsAfterPage1, 'onComplete must not re-retry within the same refresh session');
    assert.equal(countLookup(two.id), twoLookupsAfterPage1);
    assert.equal(h.status().thumbnailProgress.failed, 1);
    assert.equal(h.status().previewProgress.failed, 1);

    // Clicking manual refresh again recovers failed thumbnails and previews without re-downloading cached items.
    h.menuController.refreshList(state);
    await until(() =>
      !h.status().backgroundCatalogRefreshes &&
      h.status().thumbnailProgress.complete &&
      h.status().previewProgress.complete,
    'second manual refresh did not recover failed images');

    assert.deepEqual({ ...h.status().thumbnailProgress }, {
      total: 3, discovered: 3, ready: 3, failed: 0, pending: 0, complete: true,
    });
    assert.deepEqual({ ...h.status().previewProgress }, {
      total: 3, discovered: 3, ready: 3, failed: 0, pending: 0, complete: true,
    });
    assert.equal(countFile('file_one'), oneDownloads, 'cached item one must not be redownloaded');
    assert.equal(countFile('file_three'), threeDownloads, 'cached item three must not be redownloaded');
    assert.equal(countLookup(one.id), oneLookups);
    assert.equal(countLookup(three.id), threeLookups);
  } finally {
    h.cache.accessWrites.clear();
  }
});
test('용량 초과 쓰기 오류로 일시중단된 캐시는 수동 새로고침에서도 재다운로드 루프를 돌지 않는다', async () => {
  const refId = name => ({ ...ref(name), id: `AccountUserId_user~refimage_${name}` });
  const one = refId('one'), two = refId('two');
  let items = [one];
  let quotaExceeded = false;
  const h = cacheWorkerHarness({
    pages: new Map([[null, { items: [one], next_cursor: null }]]),
    request: () => Promise.resolve(new Response(JSON.stringify({ items, next_cursor: null }))),
    lookup: id => {
      const item = [one, two].find(entry => entry.id === id);
      return new Response(JSON.stringify({
        thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=' + item.asset_pointer.slice('sediment://'.length),
      }));
    },
    commit: (name, mode) => {
      if (quotaExceeded && mode === 'readwrite' && (name === 'thumbnails' || name === 'previews')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
    },
  });

  const state = { status: {}, input: { value: '' } };
  try {
    await h.open();
    await until(() =>
      !h.status().backgroundCatalogRefreshes &&
      h.status().thumbnailProgress.complete &&
      h.status().previewProgress.complete,
    'initial single-item cache did not complete');

    items = [one, two];
    quotaExceeded = true;
    h.menuController.refreshList(state);
    await until(() =>
      !h.status().backgroundCatalogRefreshes &&
      h.status().cacheStorageFailed &&
      h.status().previewCachePaused &&
      h.status().thumbnailProgress.failed === 1 &&
      h.status().previewProgress.failed === 1 &&
      h.status().previewTasks === 0 &&
      h.status().activeDownloads === 0 &&
      h.status().backgroundQueued === 0,
    'quota write error did not pause both thumbnail and preview caches');

    const lookupsBefore = h.calls.lookups.length;
    const imagesBefore = h.calls.images.length;
    const metaBefore = h.calls.metadata.length;

    h.menuController.refreshList(state);
    await until(() => h.calls.metadata.length >= metaBefore + 1 && !h.status().backgroundCatalogRefreshes,
      'manual refresh while write-paused did not complete');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.calls.lookups.length, lookupsBefore, 'quota-paused manual refresh must not re-lookup failed images');
    assert.equal(h.calls.images.length, imagesBefore, 'quota-paused manual refresh must not re-download failed images');
    assert.equal(h.status().cacheStorageFailed, true);
    assert.equal(h.status().previewCachePaused, true);
    assert.deepEqual({ ...h.status().thumbnailProgress }, {
      total: 2, discovered: 2, ready: 1, failed: 1, pending: 0, complete: false,
    });
    assert.deepEqual({ ...h.status().previewProgress }, {
      total: 2, discovered: 2, ready: 1, failed: 1, pending: 0, complete: false,
    });
  } finally {
    h.cache.accessWrites.clear();
  }
});

test('Azure Blob SAS 매칭·fileKey 경계·verifiedOwner·menuAvatarRequest·DownloadQueue·CatalogSession 임시 소유자 회귀', async () => {
  const dashedUuid = '7a2f1c3d-4e5b-4a6b-8c9d-0e1f2a3b4c5d';
  const hexUuid = dashedUuid.replace(/-/g, '');
  const hexRef = { asset_pointer: `sediment://file_${hexUuid}`, thumbnail_asset_pointer: null };
  const dashedRef = { asset_pointer: `sediment://file_${dashedUuid}`, thumbnail_asset_pointer: null };
  const sasUrl = `https://sdmntpreastus2.oaiusercontent.com/files/0000000018a07206_${dashedUuid}/drvs/thumbnail?se=2099-01-01T00%3A00%3A00Z&sig=ok`;
  assert.equal(thumbnailMatchesReference(sasUrl, hexRef), true);
  assert.equal(thumbnailMatchesReference(sasUrl, dashedRef), true);
  assert.equal(thumbnailMatchesReference(sasUrl.replace('/thumbnail', ''), hexRef), true);
  assert.equal(thumbnailMatchesReference(`https://sdmntpreastus2.oaiusercontent.com/files/${hexUuid}/drvs/thumbnail`, dashedRef), true);
  assert.equal(thumbnailMatchesReference('https://sdmntpreastus2.oaiusercontent.com/files/00000000_00000000-0000-4000-8000-000000000000/drvs/thumbnail', hexRef), false);
  assert.equal(thumbnailMatchesReference(`https://sdmntpreastus2.oaiusercontent.com/files/00_${dashedUuid}/files/01_${dashedUuid}/drvs/thumbnail`, hexRef), false);
  assert.equal(thumbnailMatchesReference(`https://evil.example.com/files/0000000018a07206_${dashedUuid}/drvs/thumbnail`, hexRef), false);
  assert.equal(thumbnailMatchesReference(sasUrl.replace('https://', 'http://'), hexRef), false);

  assert.equal(fileKey('prefixfile_abc'), null);
  assert.equal(fileKey('sediment://file_abc-123'), 'file_abc-123');
  assert.equal(pointerFileHex(`file_${dashedUuid}`), hexUuid);
  assert.equal(pointerFileHex('file_short'), null);
  assert.equal(verifiedOwner([{ id: 'AccountUserId_u1~r1' }, { id: 'AccountUserId_u2~r2' }]), null);
  assert.equal(verifiedOwner([{ id: 'AccountUserId_u1~r1' }, { id: 'unscoped' }]), null);
  assert.equal(verifiedOwner([{ id: 'AccountUserId_u1~r1' }]), 'AccountUserId_u1');

  assert.deepEqual(menuAvatarRequest(new URL('https://chatgpt.com/backend-api/estuary/content?id=file_abc'), 'GET'),
    { file: 'file_abc', kind: 'image' });
  assert.deepEqual(menuAvatarRequest(new URL('https://chatgpt.com/backend-api/files/download/file_abc?download_intent=false&inline=true'), 'GET'),
    { file: 'file_abc', kind: 'metadata' });
  assert.equal(menuAvatarRequest(new URL('https://chatgpt.com/backend-api/files/download/file_abc?download_intent=false&inline=true'), 'POST'), null);
  assert.equal(menuAvatarRequest(new URL('https://chatgpt.com/backend-api/files/download/file_abc?download_intent=false'), 'GET'), null);

  let fgChecks = 0;
  const queue = new DownloadQueue(1, 1);
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const order = [];
  const p1 = queue.run(async () => { order.push('fg-start'); await firstGate; order.push('fg-end'); }, undefined, () => { fgChecks++; return true; });
  const bgAbort = new AbortController();
  const pBgAborted = queue.run(async () => { order.push('should-not-run'); }, bgAbort.signal, () => false);
  const p2 = queue.run(async () => { order.push('fg2'); }, undefined, () => true);
  assert.equal(queue.active, 1);
  assert.equal(queue.size, 2);
  assert.ok(fgChecks >= 1);
  bgAbort.abort();
  await assert.rejects(pBgAborted, error => error?.name === 'AbortError');
  assert.equal(queue.size, 1);
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ['fg-start', 'fg-end', 'fg2']);
  assert.equal(queue.size, 0);

  const page2Ref = { ...ref('two'), id: 'AccountUserId_promo~ref_two' };
  const indexed = [], stored = [];
  let promotedOwner = null;
  const session = new CatalogSession({
    request: async cursor => {
      assert.equal(cursor, 'p2');
      return new Response(JSON.stringify({ items: [page2Ref], next_cursor: null }));
    },
    provisional: true,
    onOwner: owner => { promotedOwner = owner; },
    onPage: items => indexed.push(items.map(item => item.id)),
    onComplete: pages => stored.push(pages),
  });
  await session.prime(null, { items: [], next_cursor: 'p2' });
  await session.start();
  assert.equal(promotedOwner, 'AccountUserId_promo');
  assert.equal(session.owner, 'AccountUserId_promo');
  assert.deepEqual(indexed, [[], [page2Ref.id]]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].length, 2);
});

test('캐싱 모드 download 메타데이터 폭주 억제·JSON release 및 쓰기 오류 시 cachedThumbnail 우선 서빙', async () => {
  const dom = createDomStub();
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  const rowOne = new dom.StubElement('div');
  rowOne.setAttribute('role', 'menuitem');
  rowOne.append('one');
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  rowOne.__reactFiber$x = { key: one.id, memoizedProps: { item: one }, child: null, sibling: null, return: null };
  menu.append(rowOne);
  dom.document.body.append(menu);

  let metadataHits = 0;
  let releaseThumb;
  const thumbGate = new Promise(resolve => { releaseThumb = resolve; });
  const database = mockDatabase();
  const scope = JSON.stringify(['AccountUserId_user', 'account']);
  const cachedKey = JSON.stringify([scope, 'file_cached']);

  const { window } = loadRuntime({
    managed: false,
    href: 'https://chatgpt.com/c/test-meta',
    document: {
      ...dom.document,
      querySelector: s => (s === '[role="menu"]' ? menu : null),
      querySelectorAll: s => (s === '[role="menu"]' ? [menu] : []),
      createElement: tag => tag === 'canvas'
        ? { getContext: () => ({ drawImage() {} }), toBlob: cb => cb(new Blob(['p'], { type: 'image/webp' })),
          toDataURL: () => 'data:image/webp;base64,YWJj' }
        : new dom.StubElement(tag),
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    URLSearchParams,
    innerHeight: 1000,
    indexedDB: database,
    Blob,
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
      if (url.pathname.endsWith('/reference-images')) {
        return new Response(JSON.stringify({ items: [one], next_cursor: null }));
      }
      if (url.pathname.endsWith('/thumbnail_url')) {
        await thumbGate;
        return new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_one' }));
      }
      if (url.pathname.endsWith('/estuary/content')) return new Response('valid-image', { headers: { 'Content-Type': 'image/png' } });
      if (url.pathname === '/backend-api/files/download/file_one') {
        metadataHits++;
        return new Response(JSON.stringify({ download_url: 'https://cdn.example.invalid/json-real' }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
    expose: ['window.testLoader = thumbnailLoader;', 'window.testMenus = menuController;',
      'window.testBridge = nativeBridge;', 'window.testCache = thumbnailCache;',
      'window.testSetWriteFail = v => { storageWriteFailed = v; };', 'window.testInventory = inventory;',
      'window.testActiveScope = () => activeScope;'],
  });

  try {
    await new Promise(resolve => setImmediate(resolve));
    database.stores.get('thumbnails').set(cachedKey, {
      key: cachedKey, savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000, dataUrl: 'data:image/webp;base64,Y2FjaGVk',
    });

    await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'account' } });
    await until(() => window.__referenceMenuFastStatus().identityReady, 'identity not ready');
    await window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { 'ChatGPT-Account-ID': 'account' } });
    window.testMenus.updateMenus();

    const metaPromise = window.fetch('https://chatgpt.com/backend-api/files/download/file_one?download_intent=false&inline=true');
    await until(() => window.__referenceMenuFastStatus().waitingImages === 1, 'metadata request should be queued in pending');
    assert.equal(metadataHits, 0, 'metadata fetch must be suppressed while menu caches/holds');

    // Thumbnail save must NOT settle metadata requests with PNG bytes; keep held while menu stays open.
    releaseThumb();
    await until(() => window.testInventory.summary().ready === 1, 'thumbnail save did not finish');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(metadataHits, 0, 'thumbnail hit/save must not execute or contaminate metadata request');

    // Releasing on click/failure must execute the real JSON perform.
    window.testBridge.releaseNativeImages(window.testActiveScope(), 'file_one');
    const metaResp = await metaPromise;
    const metaJson = await metaResp.json();
    assert.equal(metadataHits, 1);
    assert.equal(metaJson.download_url, 'https://cdn.example.invalid/json-real');

    // Under storageWriteFailed, cachedThumbnail must still resolve as ready without triggering a download.
    window.testInventory.register([
      { ...ref('cached'), id: 'AccountUserId_user~refimage_cached' },
      { ...ref('uncached'), id: 'AccountUserId_user~refimage_uncached' },
    ]);
    window.testSetWriteFail(true);
    let uncachedCalls = 0;
    window.testLoader.queueThumbnail(window.testActiveScope(), 'file_cached', () => { throw new Error('must not download cached'); });
    window.testLoader.queueThumbnail(window.testActiveScope(), 'file_uncached', () => { uncachedCalls++; });
    await until(() => window.testInventory.summary().ready === 2 && window.testInventory.summary().failed === 1 && window.testLoader.tasks.size === 0,
      'cached thumbnail should resolve while storageWriteFailed=true');
    assert.equal(uncachedCalls, 0);
    assert.equal(window.__referenceMenuFastStatus().thumbnailHits >= 1, true);
  } finally {
    window.testCache.accessWrites.clear();
  }
});

test('비캐싱 읽기 전용 메뉴 아바타 요청 보류·선택/해제 시 release 및 Storage.prune 만료 레코드 우선 삭제', async () => {
  const dom = createDomStub();
  const docListeners = new Map();
  dom.document.addEventListener = (type, fn) => {
    const list = docListeners.get(type) || [];
    list.push(fn);
    docListeners.set(type, list);
  };
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  const two = { ...ref('two'), id: 'AccountUserId_user~refimage_two' };
  const rowOne = new dom.StubElement('div');
  rowOne.setAttribute('role', 'menuitem');
  rowOne.append('one');
  rowOne.__reactFiber$x = { key: one.id, child: null, sibling: null, return: null };
  const rowTwo = new dom.StubElement('div');
  rowTwo.setAttribute('role', 'menuitem');
  rowTwo.append('two');
  rowTwo.__reactFiber$x = { key: two.id, child: null, sibling: null, return: null };
  menu.append(rowOne, rowTwo);
  dom.document.body.append(menu);

  const database = mockDatabase();
  let imgFetches = 0;
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/g/g-space',
    document: {
      ...dom.document,
      querySelector: s => (s === '[role="menu"]' ? menu : null),
      querySelectorAll: s => (s === '[role="menu"]' ? [menu] : []),
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    URLSearchParams,
    innerHeight: 1000,
    indexedDB: database,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
      if (url.pathname.endsWith('/estuary/content')) {
        imgFetches++;
        return new Response('img', { headers: { 'Content-Type': 'image/png' } });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
    expose: ['window.testStorage = storage;', 'window.testMenus = menuController;', 'window.testReadOnlyPending = readOnlyPending;'],
  });

  await new Promise(resolve => setImmediate(resolve));
  const scope = seedCatalog(database, [one, two], { account: 'account', identity: 'initial-user', ageMinutes: 1 });
  database.stores.get('thumbnails').set(JSON.stringify([scope, 'file_one']), {
    key: JSON.stringify([scope, 'file_one']), savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000, dataUrl: 'data:image/webp;base64,b25l',
  });
  database.stores.get('thumbnails').set(JSON.stringify([scope, 'file_two']), {
    key: JSON.stringify([scope, 'file_two']), savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000, dataUrl: 'data:image/webp;base64,dHdv',
  });
  // Also seed an expired thumbnail with a HIGHER accessedAt than valid rows to verify Storage.prune deletes expired first.
  const newerExpiredKey = JSON.stringify([scope, 'file_expired_newer_access']);
  database.stores.get('thumbnails').set(newerExpiredKey, {
    key: newerExpiredKey, savedAt: Date.now() - 40 * 86400000, accessedAt: Date.now() + 999999, dataUrl: 'data:image/webp;base64,ZXhw',
  });

  const pruned = await window.testStorage.prune(new Set(), 2);
  assert.equal(pruned.includes(newerExpiredKey), true, 'expired record with newer accessedAt must be pruned');
  assert.equal(database.stores.get('thumbnails').has(newerExpiredKey), false);

  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'account' } });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'identity not ready');
  const catResp = await window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { 'ChatGPT-Account-ID': 'account' } });
  assert.equal((await catResp.json()).items.length, 2);

  const reqOne = window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_one');
  const ctrlTwo = new AbortController();
  const reqTwo = window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_two', { signal: ctrlTwo.signal });
  await until(() => window.testReadOnlyPending.size === 2, 'read-only menu avatar requests must be held');
  assert.equal(imgFetches, 0);

  // Clicking rowOne releases file_one immediately via beforeReferenceSelection -> releaseReadOnlyPending.
  for (const fn of docListeners.get('click') || []) fn({ type: 'click', target: rowOne, button: 0, preventDefault() {}, stopImmediatePropagation() {} });
  await reqOne;
  assert.equal(imgFetches, 1);

  // Unmounting the menu cancels remaining readOnlyPending requests.
  menu.isConnected = false;
  window.testMenus.updateMenus();
  await assert.rejects(reqTwo, error => error?.name === 'AbortError');
  assert.equal(window.testReadOnlyPending.size, 0);
});

test('beforeReferenceSelection 스페이스바 @멘션 미리보기 유지 및 pruneSelection·ComposerMentions 줄바꿈 회귀', async () => {
  const dom = createDomStub();
  const docListeners = new Map();
  dom.document.addEventListener = (type, fn) => {
    const list = docListeners.get(type) || [];
    list.push(fn);
    docListeners.set(type, list);
  };
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  const row = new dom.StubElement('div');
  row.setAttribute('role', 'menuitem');
  const one = { ...ref('one'), id: 'AccountUserId_user~refimage_one' };
  let aborted = false;
  let recreateCalls = 0;
  row.__reactFiber$x = {
    memoizedProps: { item: one },
    child: null, sibling: null,
    return: {
      memoizedProps: { onSelect: () => { recreateCalls++; } },
      return: null, child: null, sibling: null,
    },
  };
  menu.append(row);
  dom.document.body.append(menu);

  // Wrapped inline pill whose getClientRects()[0] starts to the right of bounding rect.left.
  const pill = new dom.StubElement('span');
  pill.setAttribute('data-prompt-link-href', `chatgpt-reference-image://${encodeURIComponent(one.id)}?assetPointer=${encodeURIComponent(one.asset_pointer)}`);
  pill.matches = s => s.includes('data-prompt-link-href');
  pill.offsetWidth = 80; pill.offsetHeight = 20;
  pill._rect = { left: 10, top: 100, right: 90, bottom: 140, width: 80, height: 40 };
  pill.getClientRects = () => [{ left: 50, top: 100, right: 90, bottom: 120, width: 40, height: 20 }];
  const box = new dom.StubElement('span');
  box.offsetWidth = 14; box.offsetHeight = 14;
  box._rect = { left: 52, top: 103, right: 66, bottom: 117, width: 14, height: 14 };
  const pillImg = new dom.StubElement('img');
  pillImg._rect = { ...box._rect };
  box.append(pillImg);
  pill.append(box, 'one');
  dom.document.body.append(pill);

  const database = mockDatabase();
  const scope = JSON.stringify(['AccountUserId_user', 'account']);
  const thumbKey = JSON.stringify([scope, 'file_one']);

  const nonMenuEl = new dom.StubElement('div');
  const { window } = loadRuntime({
    managed: false,
    href: 'https://chatgpt.com/c/test-sel',
    document: { ...dom.document, querySelectorAll: s => (s.includes('data-prompt-link-href') ? [pill] : []) },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    URLSearchParams,
    innerHeight: 1000,
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: database,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'initial-user' }));
      if (url.pathname.endsWith('/reference-images')) return new Response(JSON.stringify({ items: [one], next_cursor: null }));
      if (url.pathname.endsWith('/thumbnail_url')) {
        return new Promise((resolve, reject) => {
          (init?.signal || input?.signal)?.addEventListener('abort', () => { aborted = true; reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
        });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
    expose: ['window.testHover = hoverPreview;', 'window.testMentions = composerMentions;',
      'window.testStored = storedThumbnails;', 'window.testBridge = nativeBridge;'],
  });

  await new Promise(resolve => setImmediate(resolve));
  seedCatalog(database, [one], { account: 'account', identity: 'initial-user', ageMinutes: 1 });
  database.stores.get('thumbnails').set(thumbKey, {
    key: thumbKey, savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000, dataUrl: 'data:image/webp;base64,cGlsbA==',
  });

  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'account' } });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'identity not ready');

  await until(() => window.testMentions.ownerScope('AccountUserId_user'), 'owner scope must hydrate');
  window.testMentions.paintIcons();
  await until(() => pill.querySelector('[data-ref-fast-mention-icon]'), 'wrapped pill icon overlay must be inserted');
  const overlay = pill.querySelector('[data-ref-fast-mention-icon]');
  assert.equal(overlay.style.left, '2px', 'wrapped inline pill overlay must anchor to getClientRects()[0].left (52 - 50 = 2px)');
  overlay.onerror?.();
  assert.equal(pill.querySelector('[data-ref-fast-mention-icon]'), null, 'onerror must remove broken overlay');
  assert.equal(window.testStored.records.has(thumbKey), false);
  assert.equal(window.testStored.knownKeys.has(thumbKey), false);

  // Spacebar on a non-menuitem keeps an open @-mention hoverPreview open.
  let closedCount = 0;
  const origClose = window.testHover.close.bind(window.testHover);
  window.testHover.close = () => { closedCount++; origClose(); };
  window.testHover.target = { key: 'k', context: { mention: true } };
  for (const fn of docListeners.get('keydown') || []) fn({ type: 'keydown', key: ' ', target: nonMenuEl });
  assert.equal(closedCount, 0, 'Spacebar outside menuitem must not close mention preview');

  // pruneSelection aborts un-invoked selection when its menu disconnects.
  const selCtrl = new AbortController();
  selCtrl.signal.addEventListener('abort', () => { aborted = true; });
  window.testBridge.selection = { controller: selCtrl, menu, invoked: false };
  menu.isConnected = false;
  window.testBridge.pruneSelection();
  assert.equal(aborted, true);
  assert.equal(window.testBridge.selection, null);
  assert.equal(recreateCalls, 0);
});

test('H1·M2~M5: 교차 계정 토큰 차단·프로비저널 카탈로그 정리·동시 부트스트랩 병합·무효화 경합 방어', async () => {
  const one = { ...ref('one'), id: 'AccountUserId_real~refimage_one' };
  const dom = createDomStub();
  const database = mockDatabase();
  let rootFetches = 0;
  let releaseMe;
  let meGate = new Promise(resolve => { releaseMe = resolve; });
  let firstBootstrapCalls = 0;
  let releaseFirstBootstrap;
  let firstBootstrapGate = new Promise(resolve => { releaseFirstBootstrap = resolve; });
  let currentMe = 'user-a';

  const { window } = loadRuntime({
    managed: false,
    href: 'https://chatgpt.com/c/test-h1-m2',
    document: dom.document,
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    indexedDB: database,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const auth = effectiveRequestHeaders(input, init).get('Authorization');
      if (url.pathname === '/backend-api/me') {
        await meGate;
        return new Response(JSON.stringify({ id: currentMe }));
      }
      if (url.pathname.endsWith('/reference-images')) {
        if (auth === 'Bearer user-b') {
          return new Response(JSON.stringify({ items: [{ ...ref('b'), id: 'AccountUserId_userB~refimage_b' }], next_cursor: null }));
        }
        rootFetches++;
        if (firstBootstrapCalls === 0) {
          firstBootstrapCalls++;
          await firstBootstrapGate;
        }
        return new Response(JSON.stringify({ items: [one], next_cursor: null }));
      }
      if (url.pathname.endsWith('/estuary/content')) return new Response('img', { headers: { 'Content-Type': 'image/png' } });
      throw new Error(`Unexpected ${url.pathname}`);
    },
    expose: ['window.testCatalog = catalogController;', 'window.testDrop = dropCatalogScope;', 'window.testStorage = storage;'],
  });

  // H1: Concurrent /me is awaited before serving catalog, and mismatched Bearer user-b passes through live.
  await new Promise(resolve => setImmediate(resolve));
  const pendingMe = window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer user-a', 'ChatGPT-Account-ID': 'acc' } });
  const provisionalScope = JSON.stringify(['user-a', 'acc']);
  database.stores.get('catalogs').set(provisionalScope, {
    key: provisionalScope, savedAt: Date.now() - 1000, identity: 'user-a', provisional: true,
    pages: [{ cursor: null, items: [], next_cursor: null }],
  });
  releaseMe();
  await pendingMe;
  await until(() => window.__referenceMenuFastStatus().identityReady, '/me must finish');

  const userBResp = await window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', {
    headers: { Authorization: 'Bearer user-b', 'ChatGPT-Account-ID': 'acc' },
  });
  assert.equal((await userBResp.json()).items[0].id, 'AccountUserId_userB~refimage_b', 'mismatched Authorization must not receive user-a stored catalog');

  // Remove empty provisional record and test M4 concurrent cursor===null coalescing onto pendingBootstrap.
  database.stores.get('catalogs').delete(provisionalScope);
  window.testCatalog.records.delete(provisionalScope);
  const req1 = window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', {
    headers: { Authorization: 'Bearer user-a', 'ChatGPT-Account-ID': 'acc' },
  });
  const req2 = window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', {
    headers: { Authorization: 'Bearer user-a', 'ChatGPT-Account-ID': 'acc' },
  });
  await until(() => firstBootstrapCalls === 1, 'first bootstrap did not start');
  releaseFirstBootstrap();
  const [r1, r2] = await Promise.all([req1, req2]);
  assert.equal((await r1.json()).items[0].id, one.id);
  assert.equal((await r2.json()).items[0].id, one.id);
  assert.equal(rootFetches, 1, 'concurrent root fetches must coalesce onto pendingBootstrap');

  // M3: cachedForAccount prefers newest non-empty non-provisional valid catalog across memory and disk.
  const newerRealScope = JSON.stringify(['AccountUserId_real', 'acc']);
  database.stores.get('catalogs').set(provisionalScope, {
    key: provisionalScope, savedAt: Date.now(), identity: 'user-a', provisional: true,
    pages: [{ cursor: null, items: [], next_cursor: null }],
  });
  const chosen = await window.testCatalog.cachedForAccount('acc', 'user-a');
  assert.equal(chosen?.key, newerRealScope, 'cachedForAccount must prefer non-empty non-provisional catalog over newer empty provisional one');

  // M5: dropCatalogScope invalidates in-flight onComplete so stale completion does not resurrect record.
  window.testDrop(newerRealScope, { local: true });
  assert.equal(window.testCatalog.invalidations.get(newerRealScope) >= 1, true);
});

test('H2·M11·H3: 조건부/Range 헤더 우회, Fetch 헤더 교체 규칙, 미검증 소유자 및 identity 격리', async () => {
  const conditionalHeaders = ['Range', 'If-None-Match', 'If-Modified-Since', 'If-Match', 'If-Range', 'If-Unmodified-Since'];
  const avatarUrl = new URL('https://chatgpt.com/backend-api/estuary/content?id=file_abc');
  for (const name of conditionalHeaders) {
    assert.equal(
      menuAvatarRequest(avatarUrl, 'GET', new Headers({ [name]: 'val' })),
      null,
      `${name} header must bypass menuAvatarRequest`,
    );
  }
  assert.equal(menuAvatarRequest(avatarUrl, 'GET', new Headers({ Accept: 'image/*' }))?.file, 'file_abc');

  const inputReq = new Request('https://chatgpt.com/backend-api/me', { headers: { 'X-From-Input': '1', Authorization: 'Bearer in' } });
  const mergedNoInit = effectiveRequestHeaders(inputReq, undefined);
  assert.equal(mergedNoInit.get('X-From-Input'), '1');
  const replacedByInit = effectiveRequestHeaders(inputReq, { headers: { 'X-From-Init': '2' } });
  assert.equal(replacedByInit.get('X-From-Init'), '2');
  assert.equal(replacedByInit.has('X-From-Input'), false);

  // H3: unverified DOM pill owner must not read another user's cached thumbnail even inside the same account string.
  const dom = createDomStub({ hidden: true });
  const attackerRef = { ...ref('secret'), id: 'AccountUserId_victim~refimage_secret' };
  const pill = new dom.StubElement('span');
  pill.setAttribute('data-prompt-link-href', `chatgpt-reference-image://${encodeURIComponent(attackerRef.id)}?assetPointer=${encodeURIComponent(attackerRef.asset_pointer)}`);
  pill.matches = s => s.includes('data-prompt-link-href');
  pill.offsetWidth = 20; pill.offsetHeight = 20;
  pill._rect = { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 };
  const box = new dom.StubElement('span');
  box.offsetWidth = 14; box.offsetHeight = 14; box._rect = { left: 2, top: 2, right: 16, bottom: 16, width: 14, height: 14 };
  box.append(new dom.StubElement('img'));
  pill.append(box, 'secret');
  const database = mockDatabase();

  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/',
    document: { ...dom.document, querySelectorAll: s => (s.includes('data-prompt-link-href') ? [pill] : []) },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    KeyboardEvent: class KeyboardEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: database,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'user-attacker' }));
      throw new Error(`Unexpected ${url.pathname}`);
    },
    expose: ['window.testMentions = composerMentions;', 'window.testStored = storedThumbnails;', 'window.testPreviewUrl = storedPreviewUrl;'],
  });

  await new Promise(resolve => setImmediate(resolve));
  const victimScope = JSON.stringify(['AccountUserId_victim', 'acc']);
  const victimThumbKey = JSON.stringify([victimScope, 'file_secret']);
  database.stores.get('thumbnails').set(victimThumbKey, {
    key: victimThumbKey, identity: 'user-victim', savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000,
    dataUrl: 'data:image/webp;base64,c2VjcmV0',
  });
  const victimPrevKey = JSON.stringify([victimScope, attackerRef.id, attackerRef.asset_pointer, null]);
  database.stores.get('previews').set(victimPrevKey, {
    key: victimPrevKey, scope: victimScope, identity: 'user-victim', savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000,
    blob: new Blob(['victim-preview'], { type: 'image/webp' }),
  });

  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer atk', 'ChatGPT-Account-ID': 'acc' } });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'attacker login failed');
  window.testMentions.paintIcons();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pill.querySelector('[data-ref-fast-mention-icon]'), null, 'unverified DOM owner must not receive icon overlay');
  assert.equal(await window.testStored.load(victimThumbKey), null, 'thumbnail with mismatched identity must be rejected');
  assert.equal(await window.testPreviewUrl(victimPrevKey), null, 'preview with mismatched identity must be rejected');
});

test('M1·M14·M15·M16·M18: 개인 계정 옵저버 우선·ID 우선 바인딩·멘션 갱신 및 onerror·캐노니컬 파일 일치·RecentMisses 상한', async () => {
  // M1: Personal account nativeCatalog prefers active observer matching personalUserId.
  const staleQuery = { queryKey: ['chatgpt-reference-images', 'other-account', 'stale'], state: { data: [ref('stale')] }, options: {}, observers: [] };
  const activeQuery = { queryKey: ['chatgpt-reference-images', 'personal-u1', 'live'], state: { data: [ref('live')] }, options: {}, observers: [{}] };
  const rowNode = {
    __reactFiber$x: {
      key: 'AccountUserId_u~refimage_live',
      memoizedProps: {},
      return: {
        memoizedProps: { cacheKey: 'live', items: [], onRecreate() {} },
        updateQueue: { memoCache: { data: [[{ get() {}, query: true, queryClient: { getQueryCache: () => ({ findAll: () => [staleQuery, activeQuery] }) } }]] } },
        return: null,
      },
    },
  };
  const foundCatalog = nativeCatalog(rowNode, null, 'personal-u1');
  assert.equal(foundCatalog?.query, activeQuery, 'personal account must prefer active personalUserId query over stale observerless query');

  // M14: MenuRows.bind with explicit detail.id never falls back to byName.
  const idx = new ReferenceIndex();
  const realA = { ...ref('a'), entity_name: 'Unique', id: 'AccountUserId_u~refimage_a' };
  const idxState = { rows: [], rowsById: new Map(), rowsByLabel: new Map(), rowsByFile: new Map(), details: new WeakMap(), dirtyRows: new Set(), dirtyIds: new Set(), dirtyNames: new Set(), references: new WeakMap() };
  idx.apply([realA]);
  const rows = new MenuRows(idx);
  const rowDom = new Element();
  idxState.details.set(rowDom, { labels: ['Unique'], id: 'AccountUserId_u~refimage_missing', fallback: 'Unique', normalized: null });
  rows.bind(idxState, rowDom);
  assert.equal(idxState.references.get(rowDom), undefined, 'explicit missing fiber ID must not fall back to unique byName match');

  // M18: RecentMisses caps at maxEntries and evicts expired entries.
  let now = 1000;
  const misses = new RecentMisses(60000, () => now, 3);
  misses.add('k1'); now += 10; misses.add('k2'); now += 10; misses.add('k3'); now += 10; misses.add('k4');
  assert.equal(misses.at.size, 3);
  assert.equal(misses.has('k1'), false);
  assert.equal(misses.has('k4'), true);

  // M15 & M16: Mention pill href update + canonical file mismatch passthrough in handleMenuImage.
  const dom = createDomStub();
  const database = mockDatabase();
  const oneWithThumb = { id: 'AccountUserId_u~refimage_one', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_full', thumbnail_asset_pointer: 'sediment://file_thumb' };
  const two = { ...ref('two'), id: 'AccountUserId_u~refimage_two' };
  const pill = new dom.StubElement('span');
  pill.setAttribute('data-prompt-link-href', `chatgpt-reference-image://${encodeURIComponent(oneWithThumb.id)}?assetPointer=sediment://file_full&thumbnailAssetPointer=sediment://file_thumb`);
  pill.matches = s => s.includes('data-prompt-link-href');
  pill.offsetWidth = 40; pill.offsetHeight = 20; pill._rect = { left: 0, top: 0, right: 40, bottom: 20, width: 40, height: 20 };
  const pBox = new dom.StubElement('span');
  pBox.offsetWidth = 14; pBox.offsetHeight = 14; pBox._rect = { left: 2, top: 2, right: 16, bottom: 16, width: 14, height: 14 };
  const pImg = new dom.StubElement('img');
  pImg._rect = { ...pBox._rect };
  pBox.append(pImg);
  pill.append(pBox, 'One');
  dom.document.body.append(pill);

  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  const mRow = new dom.StubElement('div');
  mRow.setAttribute('role', 'menuitem');
  mRow.append('One');
  mRow.__reactFiber$x = { key: oneWithThumb.id, return: null };
  menu.append(mRow);
  dom.document.body.append(menu);

  let passthroughFull = 0;
  const origQueryAll = dom.document.querySelectorAll;
  const { window } = loadRuntime({
    managed: false,
    href: 'https://chatgpt.com/c/test-m15-m16',
    document: {
      ...dom.document,
      querySelectorAll: s => {
        if (s.includes('data-prompt-link-href')) return [pill];
        if (s.includes('[role="menu"]')) return [menu];
        return origQueryAll.call(dom.document, s);
      },
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    URLSearchParams,
    innerHeight: 1000,
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: database,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'u1' }));
      if (url.pathname.endsWith('/reference-images')) return new Response(JSON.stringify({ items: [oneWithThumb, two], next_cursor: null }));
      if (url.pathname.endsWith('/estuary/content')) {
        if (url.searchParams.get('id') === 'file_full') passthroughFull++;
        return new Response('ok', { headers: { 'Content-Type': 'image/png' } });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
    expose: ['window.testMentions = composerMentions;', 'window.testMenus = menuController;', 'window.testStored = storedThumbnails;'],
  });

  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer t', 'ChatGPT-Account-ID': 'acc' } });
  await until(() => window.__referenceMenuFastStatus().identityReady, 'identity failed');
  await window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { 'ChatGPT-Account-ID': 'acc' } });
  window.testMenus.updateMenus();
  await until(() => window.testMentions.ownerScope('AccountUserId_u'), 'owner scope failed');

  const scope = window.testMentions.ownerScope('AccountUserId_u');
  database.stores.get('thumbnails').set(JSON.stringify([scope, 'file_thumb']), {
    key: JSON.stringify([scope, 'file_thumb']), identity: 'u1', savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000,
    dataUrl: 'data:image/webp;base64,dGh1bWI=',
  });
  database.stores.get('thumbnails').set(JSON.stringify([scope, 'file_two']), {
    key: JSON.stringify([scope, 'file_two']), identity: 'u1', savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000,
    dataUrl: 'data:image/webp;base64,dHdv',
  });

  window.testStored.misses.clear();
  window.testMentions.paintIcons();
  await until(() => pill.querySelector('[data-ref-fast-mention-icon]'), 'initial overlay must render');
  const firstOverlay = pill.querySelector('[data-ref-fast-mention-icon]');
  assert.equal(firstOverlay.src, 'data:image/webp;base64,dGh1bWI=');

  // Swap pill attribute -> paintIcons updates overlay cleanly.
  pill.setAttribute('data-prompt-link-href', `chatgpt-reference-image://${encodeURIComponent(two.id)}?assetPointer=sediment://file_two`);
  window.testMentions.paintIcons();
  await until(() => pill.querySelector('[data-ref-fast-mention-icon]')?.src === 'data:image/webp;base64,dHdv', 'updated pill href must replace overlay');
  // onerror on pill overlay records miss cleanly.
  const replacedOverlay = pill.querySelector('[data-ref-fast-mention-icon]');
  replacedOverlay.onerror();
  assert.equal(window.testStored.misses.has(JSON.stringify([scope, 'file_two'])), true);

  // M16: requesting asset_pointer (file_full) when thumbnail_asset_pointer (file_thumb) is canonical passes through.
  const fullResp = await window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_full');
  assert.equal(await fullResp.text(), 'ok');
  assert.equal(passthroughFull, 1);
});

test('M7·M8·M12·M13·L4·L9·래핑된 멘션 CSS: 만료 카탈로그 정리·강제 종료 재연결·aborted PreviewLoader 무시·HoverPreview 무효화·max-width:none', async () => {
  // M13: PreviewLoader never reuses an aborted task.
  const loader = new PreviewLoader({
    cache: { async peek() { return null; }, async get() { return null; }, async store() {}, async prune() { return []; }, protectedKeys: new Set(), protectionReady: true },
    queue: { run: fn => fn(new AbortController().signal), drain() {} },
    load: async () => new Response('img', { headers: { 'Content-Type': 'image/png' } }),
    scope: () => 's',
    changed() {},
  });
  const entry = { key: 'k1', signature: 'sig', reference: { id: 'r1', asset_pointer: 'sediment://file_1' }, transport: { scope: 's' }, controller: new AbortController() };
  const firstTask = loader.ensure(entry);
  firstTask.controller.abort();
  const secondTask = loader.ensure(entry);
  assert.notEqual(secondTask, firstTask, 'aborted PreviewLoader task must not be reused');
  await Promise.allSettled([firstTask.ready, secondTask.ready]);

  // L4: PersistentPreviewCache.pruneNow removes evicted keys from memory and delete clears invalidated.
  let now = 10_000;
  const fakeUrls = { count: 0, createObjectURL() { return `blob:${++this.count}`; }, revokeObjectURL() {} };
  const pCache = new PersistentPreviewCache({
    async get() { return null; },
    async delete() {},
    async prune() { return ['evicted']; },
    async put() {},
    async request(store, mode, action) {
      if (store === 'previews' && mode === 'readwrite') {
        const deleted = [];
        const table = {
          getAll: () => {
            const req = { result: [{ key: 'evicted', savedAt: 1, accessedAt: 1, blob: { size: 10 }, width: 10, height: 10 }], onsuccess: null };
            queueMicrotask(() => req.onsuccess?.());
            return req;
          },
          delete: k => deleted.push(k),
        };
        action(table);
        await new Promise(resolve => setImmediate(resolve));
        return undefined;
      }
      return undefined;
    },
  }, { now: () => now, urls: fakeUrls, scope: () => 's', identity: () => 'u1' });
  pCache.memory.put('evicted', new Blob(['x'], { type: 'image/webp' }), now);
  pCache.invalidated.add('del');
  pCache.delete('del');
  await pCache.pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pCache.invalidated.has('del'), false);
  pCache.memory.delete('evicted');
  // Verify real pruneNow deletes removed keys returned by storage.request when records fail validPreview:
  const expiredBlobRecord = { key: 'evicted', savedAt: 1, accessedAt: 1, blob: { size: 10 } };
  const pCache2 = new PersistentPreviewCache({
    async get() { return null; },
    async delete() {},
    async put() {},
    async request(store, mode, action) {
      const table = {
        getAll() {
          const req = { result: [expiredBlobRecord], onsuccess: null };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
        delete() {},
      };
      action(table);
      await new Promise(resolve => setImmediate(resolve));
    },
  }, { now: () => now, urls: fakeUrls, scope: () => 's', identity: () => 'u1' });
  pCache2.memory.put('evicted', new Blob(['x'], { type: 'image/webp' }), now);
  await pCache2.pruneNow();
  assert.equal(pCache2.memory.entries.has('evicted'), false);

  // L9: HoverPreview closes target if valid() turns false mid-load inside run().
  let targetValid = true, closed = false, shownReady = false, resolveLoad;
  const hp = new HoverPreview({
    delay: 0,
    cache: { get: async () => null },
    load: async () => 'blob:1',
    resolve: () => new Promise(resolve => { resolveLoad = () => resolve('blob:1'); }),
    show({ status }) { if (status === 'ready') shownReady = true; },
    hide() { closed = true; },
    current: () => targetValid,
  });
  hp.open('hk', { id: 'r1' }, { row: {}, container: {} });
  closed = false;
  await until(() => resolveLoad, 'HoverPreview.run did not reach resolve');
  assert.equal(closed, false);
  targetValid = false;
  resolveLoad();
  await until(() => closed, 'HoverPreview must close when target invalidates before load settles');
  assert.equal(shownReady, false);
  assert.equal(hp.target, null);

  // M7 & M8 & mount CSS: Storage.pruneCatalogs, allowEviction=false on incomplete inventory, CSS max-width:none.
  const dom = createDomStub();
  const head = new dom.StubElement('head');
  const database = mockDatabase();
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/',
    document: { ...dom.document, head },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    KeyboardEvent: class KeyboardEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: database,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async () => new Response('{}'),
    expose: [
      'window.testStorage = storage;',
      'window.testCache = thumbnailCache;',
      'window.testLoader = thumbnailLoader;',
      'window.testSetFailed = db => { storageWriteFailed = true; storageWriteConnectionOnly = false; thumbnailLoader.lastWriteErrorDb = db; };',
    ],
  });
  await new Promise(resolve => setImmediate(resolve));

  const styleEl = head.children.find(el => el.tagName === 'STYLE');
  assert.ok(styleEl, 'mount must inject stylesheet');
  assert.match(styleEl.textContent, /\[data-ref-fast-mention-icon\][^}]*max-width:none;\s*max-height:none;/);
  assert.match(styleEl.textContent, /\.ref-fast-thumbnail[^}]*max-width:none;\s*max-height:none;/);

  const expiredKey = JSON.stringify(['AccountUserId_u', 'acc']);
  const freshKey = JSON.stringify(['AccountUserId_u2', 'acc']);
  database.stores.get('catalogs').set(expiredKey, { key: expiredKey, savedAt: Date.now() - 30 * 3600 * 1000, identity: 'u1', pages: [{ items: [], next_cursor: null }] });
  database.stores.get('catalogs').set('corrupt', { key: 'corrupt', savedAt: 'bad' });
  database.stores.get('catalogs').set(freshKey, { key: freshKey, savedAt: Date.now() - 1000, identity: 'u1', pages: [{ items: [], next_cursor: null }] });
  const prunedCatalogs = await window.testStorage.pruneCatalogs();
  assert.deepEqual([...prunedCatalogs].sort(), ['corrupt', expiredKey].sort());
  assert.equal(database.stores.get('catalogs').has(freshKey), true);
  assert.equal(database.stores.get('catalogs').has(expiredKey), false);

  // M8: incomplete inventory prevents valid un-protected thumbnail eviction.
  const t1 = JSON.stringify([freshKey, 'file_t1']);
  const t2 = JSON.stringify([freshKey, 'file_t2']);
  database.stores.get('thumbnails').set(t1, { key: t1, savedAt: Date.now() - 2000, accessedAt: Date.now() - 2000, dataUrl: 'data:image/webp;base64,MQ==' });
  database.stores.get('thumbnails').set(t2, { key: t2, savedAt: Date.now() - 1000, accessedAt: Date.now() - 1000, dataUrl: 'data:image/webp;base64,Mg==' });
  await window.testStorage.prune(new Set(), 1, { allowEviction: false });
  assert.equal(database.stores.get('thumbnails').size, 2, 'allowEviction=false must preserve valid records even above limit');

  // M12: forced-close error from closedDbs promotes storageWriteConnectionOnly and clears on reconnect.
  const failedDb = {};
  window.testStorage.closedDbs.add(failedDb);
  window.testSetFailed(failedDb);
  window.testStorage.onReconnect();
  assert.equal(window.__referenceMenuFastStatus().cacheStorageFailed, false, 'forced-close write failure must resume on reconnect');
});

test('thumbnail_url이 null이면 /files/download로 폴백하고 검증·비재시도 경계를 지킨다', async () => {
  const seen = [];
  let routeHandler = () => new Response('{}', { status: 404 });
  const fakeFetch = async input => {
    const url = typeof input === 'string' ? input : input.url;
    seen.push(url);
    return routeHandler(url);
  };
  const { window: w2 } = loadRuntime({
    fetch: fakeFetch,
    indexedDB: mockDatabase(),
    expose: [
      'window.testLoader = thumbnailLoader;',
      'window.testTransport = () => ({ scope: JSON.stringify(["AccountUserId_u", "acc"]), api: referenceTransport(originalFetch, new Request("https://chatgpt.com/backend-api/files/library/reference-images?limit=50", { credentials: "include", headers: { "ChatGPT-Account-ID": "acc" } }), undefined, "https://chatgpt.com") });',
    ],
  });
  const transport = w2.testTransport();

  // 1. thumbnail_url: null -> /files/download/<file> full URL fallback succeeds.
  seen.length = 0;
  const itemOne = { id: 'AccountUserId_u~refimage_one', entity_name: 'One', asset_pointer: 'sediment://file_one', thumbnail_asset_pointer: null };
  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/backend-api/files/download/file_one?download_intent=false&inline=true')) {
      return new Response(JSON.stringify({ status: 'success', download_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_one&p=sig' }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('https://chatgpt.com/backend-api/estuary/content?id=file_one')) {
      return new Response('img-one', { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    return new Response('{}', { status: 404 });
  };
  const img1 = await w2.testLoader.fetchReference(itemOne, transport);
  assert.equal(await img1.text(), 'img-one');
  assert.equal(seen.some(u => u.includes('/backend-api/files/download/file_one?download_intent=false&inline=true')), true);

  // 2. Relative /backend-api/estuary/content download_url resolves against location.origin.
  seen.length = 0;
  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: '' }), { headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/backend-api/files/download/file_one?')) {
      return new Response(JSON.stringify({ status: 'success', download_url: '/backend-api/estuary/content?id=file_one&p=rel' }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url === 'https://chatgpt.com/backend-api/estuary/content?id=file_one&p=rel') {
      return new Response('img-rel', { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    return new Response('{}', { status: 404 });
  };
  const imgRel = await w2.testLoader.fetchReference(itemOne, transport);
  assert.equal(await imgRel.text(), 'img-rel');

  // 3. Distinct thumbnail_asset_pointer (404) -> falls back to asset_pointer (200).
  seen.length = 0;
  const splitItem = { id: 'AccountUserId_u~refimage_split', entity_name: 'Split', asset_pointer: 'sediment://file_asset', thumbnail_asset_pointer: 'sediment://file_thumb' };
  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/backend-api/files/download/file_thumb?')) return new Response('{}', { status: 404 });
    if (url.includes('/backend-api/files/download/file_asset?')) {
      return new Response(JSON.stringify({ download_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_asset&p=sig' }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('https://chatgpt.com/backend-api/estuary/content?id=file_asset')) {
      return new Response('img-asset', { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    return new Response('{}', { status: 404 });
  };
  const imgSplit = await w2.testLoader.fetchReference(splitItem, transport);
  assert.equal(await imgSplit.text(), 'img-asset');

  // 4. Non-null mismatched or untrusted thumbnail_url must NOT fall back and must be retryable === false.
  for (const badThumb of ['https://chatgpt.com/backend-api/estuary/content?id=file_other', 'https://evil.example/file_one']) {
    seen.length = 0;
    routeHandler = () => new Response(JSON.stringify({ thumbnail_url: badThumb }), { headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(() => w2.testLoader.fetchReference(itemOne, transport), error => error.retryable === false);
    assert.equal(seen.some(u => u.includes('/files/download/')), false, 'mismatched verify URL must never fall back to /files/download');
  }

  // 5. Fallback invalid/mismatched/protocol-relative download_url -> retryable === false.
  for (const badDownload of ['//evil.example/file_one', 'https://chatgpt.com/backend-api/estuary/content?id=file_other']) {
    routeHandler = url => {
      if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ download_url: badDownload }), { headers: { 'Content-Type': 'application/json' } });
    };
    await assert.rejects(() => w2.testLoader.fetchReference(itemOne, transport), error => error.retryable === false);
  }

  // 6. Fallback download_url: null or 404 -> retryable === false; 500 -> retryable === true.
  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ download_url: null }), { headers: { 'Content-Type': 'application/json' } });
  };
  await assert.rejects(() => w2.testLoader.fetchReference(itemOne, transport), error => error.retryable === false);

  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
    return new Response('{}', { status: 404 });
  };
  await assert.rejects(() => w2.testLoader.fetchReference(itemOne, transport), error => error.retryable === false);

  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
    return new Response('{}', { status: 500 });
  };
  await assert.rejects(() => w2.testLoader.fetchReference(itemOne, transport), error => error.retryable === true);

  // Relative thumbnail_url resolves against origin, and invalid JSON is non-retryable and falls through pointers.
  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: '/backend-api/estuary/content?id=file_one&p=rel' }), { headers: { 'Content-Type': 'application/json' } });
    if (url === 'https://chatgpt.com/backend-api/estuary/content?id=file_one&p=rel') return new Response('img-direct-rel', { headers: { 'Content-Type': 'image/png' } });
    return new Response('{}', { status: 404 });
  };
  const directRel = await w2.testLoader.fetchReference(itemOne, transport);
  assert.equal(await directRel.text(), 'img-direct-rel');

  routeHandler = () => new Response('not-json', { status: 200, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(() => w2.testLoader.fetchReference(itemOne, transport), error => error.retryable === false);

  routeHandler = url => {
    if (url.endsWith('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/files/download/file_thumb?')) return new Response('bad-json', { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/files/download/file_asset?')) return new Response(JSON.stringify({ download_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_asset' }), { headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('https://chatgpt.com/backend-api/estuary/content?id=file_asset')) return new Response('img-after-bad-json', { headers: { 'Content-Type': 'image/png' } });
    return new Response('{}', { status: 404 });
  };
  const imgBadJsonFallback = await w2.testLoader.fetchReference(splitItem, transport);
  assert.equal(await imgBadJsonFallback.text(), 'img-after-bad-json');
});

test('1.0.4: 닫힌 popover 메뉴 무시, hydrateVerifiedOwners 캐시, 동시 루트 합치기, forced-close 유지, blob/signal 패스스루', async () => {
  // 1. Closed [popover] menus are ignored by updateMenus & menusNeedSync.
  const dom = createDomStub();
  const closedPopover = new dom.StubElement('div');
  closedPopover.setAttribute('popover', 'auto');
  closedPopover.matches = sel => sel === '[popover]:not(:popover-open)';
  const popoverMenu = new dom.StubElement('div');
  popoverMenu.setAttribute('role', 'menu');
  const closedRefItem = new dom.StubElement('button', 'One');
  closedRefItem.setAttribute('role', 'menuitem');
  closedRefItem.__reactFiber$x = { key: 'AccountUserId_u~refimage_1', return: null };
  popoverMenu.append(closedRefItem);
  closedPopover.append(popoverMenu);
  dom.document.body.append(closedPopover);

  let catalogGetAllCount = 0;
  let listCalls = 0;
  let releaseListPage;
  let blobFetchCount = 0;
  const db = mockDatabase();
  const origOpen = db.open.bind(db);
  let instrumentedDb = null;
  db.open = (name, version) => {
    const req = origOpen(name, version);
    if (req.result && req.result !== instrumentedDb) {
      instrumentedDb = req.result;
      const origTx = instrumentedDb.transaction.bind(instrumentedDb);
      instrumentedDb.transaction = (storeName, mode) => {
        const tx = origTx(storeName, mode);
        const origStore = tx.objectStore.bind(tx);
        tx.objectStore = s => {
          const store = origStore(s);
          if (storeName === 'catalogs' && mode === 'readonly') {
            const origGetAll = store.getAll;
            store.getAll = () => { catalogGetAllCount += 1; return origGetAll(); };
          }
          return store;
        };
        return tx;
      };
    }
    return req;
  };
  const testScope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const testItem = { id: 'AccountUserId_u~refimage_1', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_one', thumbnail_asset_pointer: null };

  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-104',
    document: dom.document,
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    indexedDB: db,
    localStorage: stateStorage(),
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('blob:')) { blobFetchCount += 1; return new Response('blob-ok'); }
      if (url.endsWith('/backend-api/me')) {
        return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        const parsed = new URL(url);
        if (parsed.pathname === '/backend-api/files/library/reference-images') {
          if (parsed.searchParams.get('cursor') === 'next-only') {
            return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
          }
          const acc = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined)).get('ChatGPT-Account-ID');
          if (acc === 'acc-2') {
            listCalls += 1;
            if (!releaseListPage) {
              return new Promise(resolve => {
                releaseListPage = () => resolve(new Response(JSON.stringify({ items: [testItem], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } }));
              });
            }
          }
        }
        return new Response(JSON.stringify({ items: [testItem], next_cursor: null, thumbnail_url: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testNeedSync = file => menusNeedSync(file);',
      'window.testHydrate = (id, acc) => hydrateVerifiedOwners(id, acc);',
      'window.testHydratedBuckets = hydratedOwnerBuckets;',
      'window.testLoader = thumbnailLoader;',
      'window.testSetWriteFail = v => { storageWriteFailed = v; };',
      'window.testStorage = storage;',
      'window.testSession = cacheSession;',
      'window.testStored = storedThumbnails;',
    ],
  });
  await until(() => db.stores.has('catalogs'), 'IDB upgrade did not create catalogs');
  db.stores.get('catalogs').set(testScope, {
    key: testScope, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [testItem], next_cursor: null }],
  });

  window.testMenus.updateMenus();
  assert.equal(window.__referenceMenuFastStatus().menuCount, 0);
  assert.equal(window.testNeedSync('file_one'), false, 'closed [popover] menus must be ignored by menusNeedSync');

  // 2. blob: URLs bypass window.fetch interception cleanly.
  const blobRes = await window.fetch('blob:https://chatgpt.com/abc-123');
  assert.equal(await blobRes.text(), 'blob-ok');
  assert.equal(blobFetchCount, 1);

  // 3. hydrateVerifiedOwners caches completed bucket and does not loop on repeated calls or GET /backend-api/* responses.
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-1' } });
  await new Promise(resolve => setImmediate(resolve));
  const beforeReads = catalogGetAllCount;
  await window.testHydrate('user-1', 'acc-1');
  await window.fetch('https://chatgpt.com/backend-api/conversations', { headers: { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-1' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(catalogGetAllCount, beforeReads, 'cached bucket must prevent repeat catalogs.getAll()');

  // 4. handleCatalogList concurrent cursor === null requests coalesce onto bootstrap hitting cached disk catalog without running bootstrapCatalog twice.
  window.testHydratedBuckets.clear();
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'acc-1 stored catalog did not settle');
  // Explicit { signal: null } overrides an aborted Request.signal while { signal: undefined } preserves it (cacheAllowed === true).
  const abortedAc = new AbortController();
  abortedAc.abort();
  const abortedListReq = new Request('https://chatgpt.com/backend-api/files/library/reference-images?limit=50&cursor=next-only', { signal: abortedAc.signal });
  await assert.rejects(() => window.fetch(abortedListReq, { signal: undefined }), { name: 'AbortError' });
  const sigRes = await window.fetch(abortedListReq, { signal: null });
  assert.equal(sigRes.ok, true, 'explicit { signal: null } must override aborted Request.signal in handleCatalogList');
  listCalls = 0;
  const req1 = window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-2' } });
  await until(() => releaseListPage, 'first bootstrap did not start');
  const req2 = window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-2' } });
  releaseListPage();
  await Promise.all([req1, req2]);
  assert.equal(listCalls, 1, 'coalesced concurrent cursor=null requests must not trigger a second bootstrapCatalog fetch');

  // 5. ThumbnailLoader.queueThumbnail cachePaused task does not clobber lastWriteErrorDb before reconnect.
  const activeScopeForErr = JSON.stringify(['AccountUserId_u', 'acc-2']);
  const failDb = {};
  window.testStorage.closedDbs.add(failDb);
  let pausedRejected = false;
  let triggerWriteErr = true;
  window.testLoader.queueThumbnail(activeScopeForErr, 'file_err1', () => {
    if (!triggerWriteErr) return new Response('ok', { headers: { 'Content-Type': 'image/png' } });
    throw Object.assign(new Error('closing'), { cacheStorageFailure: true, cacheConnectionFailure: false, cacheStorageDb: failDb });
  });
  await until(() => window.testLoader.tasks.size === 0 && window.__referenceMenuFastStatus().cacheStorageFailed,
    'first write failure must set cacheStorageFailed');
  assert.equal(window.testLoader.lastWriteErrorDb, failDb);
  window.testLoader.queueThumbnail(activeScopeForErr, 'file_err2', () => { pausedRejected = true; return new Response('ok'); });
  await until(() => window.testLoader.tasks.size === 0);
  assert.equal(pausedRejected, false);
  assert.equal(window.testLoader.lastWriteErrorDb, failDb, 'cachePaused task must preserve lastWriteErrorDb');
  triggerWriteErr = false;
  window.testStorage.onReconnect();
  assert.equal(window.__referenceMenuFastStatus().cacheStorageFailed, false, 'forced-close write failure must resume on reconnect');
});

test('1.0.4: pull 큐·저장 오류 정리/재연결·@멘션 DOM 재사용·read-only 세션 정리·StoredThumbnails.getAllKeys', async () => {
  // 1. Pull-based PreviewLoader promotes visible items, bounds tasks.size <= queueCap(), and StoredThumbnails.indexScope prefers getAllKeys.
  let usedGetAllKeys = false;
  const db = mockDatabase();
  const sKey = JSON.stringify(['AccountUserId_u', 'acc']);
  const tKeyOne = JSON.stringify([sKey, 'file_one']);
  const tKeyTwo = JSON.stringify([sKey, 'file_two']);
  const origOpen = db.open.bind(db);
  let wrappedDb = null;
  db.open = (name, version) => {
    const req = origOpen(name, version);
    if (req.result && req.result !== wrappedDb) {
      wrappedDb = req.result;
      const origTx = wrappedDb.transaction.bind(wrappedDb);
      wrappedDb.transaction = (storeName, mode) => {
        const tx = origTx(storeName, mode);
        const origStore = tx.objectStore.bind(tx);
        tx.objectStore = s => {
          const store = origStore(s);
          if (storeName === 'thumbnails') {
            const origKeys = store.getAllKeys;
            store.getAllKeys = () => { usedGetAllKeys = true; return origKeys(); };
            store.getAll = () => { throw new Error('indexScope should use getAllKeys instead of getAll'); };
          }
          return store;
        };
        return tx;
      };
    }
    return req;
  };

  const dom = createDomStub({ hidden: true });
  const mentionRow = new dom.StubElement('button');
  mentionRow.setAttribute('data-list-navigation-item', '');
  mentionRow.offsetWidth = 20;
  mentionRow.offsetHeight = 20;
  mentionRow._rect = { left: 100, top: 200, right: 120, bottom: 220, width: 20, height: 20 };
  const mentionSlot = new dom.StubElement('span');
  mentionSlot._rect = { left: 100, top: 200, right: 120, bottom: 220, width: 20, height: 20 };
  const appImg = new dom.StubElement('img');
  appImg._rect = { left: 100, top: 200, right: 120, bottom: 220, width: 20, height: 20 };
  mentionSlot.append(appImg);
  mentionRow.append(mentionSlot, 'one');
  const idOne = 'AccountUserId_u~refimage_one';
  const idTwo = 'AccountUserId_u~refimage_two';
  const fiberNode = { key: `reference-image:${idOne}`, child: { memoizedProps: { assetPointer: 'sediment://file_one', thumbnailAssetPointer: null }, child: null, sibling: null }, return: null };
  mentionRow.__reactFiber$x = fiberNode;
  const section = new dom.StubElement('div');
  section.setAttribute('data-mention-section-id', 'reference-images');
  section.append(mentionRow);
  dom.document.body.append(section);

  let writeShouldFail = false;
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-err',
    localStorage: stateStorage(),
    document: {
      ...dom.document,
      querySelectorAll: selector => {
        if (selector.includes('[data-list-navigation-item]')) return [mentionRow];
        if (selector.includes('data-mention-section-id')) return [section];
        return dom.body.querySelectorAll(selector);
      },
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    KeyboardEvent: class KeyboardEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: db,
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({
          items: [{ id: 'AccountUserId_u~refimage_seed', entity_name: 'Seed', entity_type: 'asset', asset_pointer: 'sediment://file_seed', thumbnail_asset_pointer: null }],
          next_cursor: null,
        }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testStored = storedThumbnails;',
      'window.testPreviewCache = hoverPreview.cache;',
      'window.testPreviewLoader = previewLoader;',
      'window.testThumbLoader = thumbnailLoader;',
      'window.testMentions = composerMentions;',
      'window.testMenus = menuController;',
      'window.testStorage = storage;',
      'window.testSources = referenceSources;',
      'window.testCacheSession = cacheSession;',
      'window.testSetActiveScope = s => { activeScope = s; };',
      'window.testObserveCreds = (h, seq) => observeCredentials(h, seq);',
      'window.testRecordOwner = (u, a, o) => recordVerifiedOwner(u, a, o);',
      'window.testClearSession = (seq, opts) => clearUserSession(seq, opts);',
      'window.testSyncClass = () => { const src = ReferenceMenuController.toString(); return { syncCount: (src.match(/^\\s*syncReadOnlyRows\\(/gm) || []).length, findCount: (src.match(/^\\s*findReadOnlyRow\\(/gm) || []).length }; };',
    ],
  });
  await until(() => db.stores.has('thumbnails'), 'IDB upgrade did not create thumbnails');
  const now = Date.now();
  db.stores.get('thumbnails').set(tKeyOne, { key: tKeyOne, savedAt: now, accessedAt: now, dataUrl: 'data:image/webp;base64,ONE1' });
  db.stores.get('thumbnails').set(tKeyTwo, { key: tKeyTwo, savedAt: now, accessedAt: now, dataUrl: 'data:image/webp;base64,TWO2' });

  await window.testStored.indexScope(sKey);
  assert.equal(usedGetAllKeys, true);
  assert.equal(window.testStored.knownKeys.has(tKeyOne), true);
  assert.equal(await window.testStored.indexedScopes.get(sKey), true);

  window.testPreviewCache.versions.set('k1', 3);
  window.testPreviewCache.clear();
  assert.equal(window.testPreviewCache.versions.size, 0);

  // Pull-based PreviewLoader bounds active tasks while promoting visible items into tasks.
  let resolvers = [];
  const pullQueue = new DownloadQueue(4, 2);
  const pullH = previewLoaderHarness({
    queue: pullQueue,
    load: () => new Promise(resolve => {
      resolvers.push(() => resolve(new Response('img', { headers: { 'content-type': 'image/png' } })));
    }),
  });
  const many = Array.from({ length: 10 }, (_, i) => ref(`item${i}`));
  pullH.loader.registerMany('scope-a', many, pullH.transport);
  assert.equal(pullH.loader.tasks.size, pullH.loader.queueCap());
  assert.equal(pullH.loader.pendingQueue.size, 10 - pullH.loader.queueCap());
  pullH.loader.setVisible([many[9].id]);
  assert.equal(pullH.loader.tasks.has(JSON.stringify(['scope-a', many[9].id, many[9].asset_pointer, many[9].thumbnail_asset_pointer])), true, 'setVisible must promote visible item from pendingQueue');
  assert.equal(pullH.loader.pendingQueue.size, 10 - pullH.loader.queueCap() - 1);
  pullH.loader.reset();
  pullH.cache.clear();

  // 2. ThumbnailLoader clears pendingQueue on storage failure and re-queues referenceSources on reconnect.
  const scopeErr = JSON.stringify(['AccountUserId_u', 'acc-err']);
  const failDb = {};
  window.testStorage.closedDbs.add(failDb);
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'acc-err' } });
  window.testCacheSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'bootstrap catalog did not settle');
  const transport = { scope: scopeErr, api: {} };
  writeShouldFail = true;
  for (let i = 0; i < 8; i++) {
    const file = `file_q_${i}`;
    const dl = () => {
      if (writeShouldFail) {
        throw Object.assign(new Error('closing'), { cacheStorageFailure: true, cacheConnectionFailure: false, cacheStorageDb: failDb });
      }
      return new Response(new Blob(['ok'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } });
    };
    window.testSources.set(file, { reference: { id: `AccountUserId_u~refimage_q${i}`, asset_pointer: `sediment://${file}`, thumbnail_asset_pointer: null }, transport });
    window.testThumbLoader.queueThumbnail(scopeErr, file, dl);
  }
  await until(() => window.__referenceMenuFastStatus().cacheStorageFailed && window.testThumbLoader.tasks.size === 0,
    'storage failure must pause and drain active tasks');
  assert.equal(window.testThumbLoader.pendingQueue.size, 0, 'storage failure must clear pendingQueue');
  assert.equal(window.__referenceMenuFastStatus().backgroundQueued, 0, 'backgroundQueued must be 0 when paused on storage failure');

  writeShouldFail = false;
  window.testThumbLoader.downloadReference = () =>
    Promise.resolve(new Response(new Blob(['ok'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
  window.testStorage.onReconnect();
  assert.equal(window.__referenceMenuFastStatus().cacheStorageFailed, false);
  assert.equal(window.testThumbLoader.tasks.size + window.testThumbLoader.pendingQueue.size > 0, true, 'reconnect must re-queue pending referenceSources');
  window.testSetActiveScope(null);

  // 3. ComposerMentions.paintIcons replaces cover when reused row changes referenceId, and clearUserSession cleans read-only icons.
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-u1', 'ChatGPT-Account-ID': 'acc' } });
  window.testRecordOwner('user-1', 'acc', 'AccountUserId_u');
  window.testMentions.paintIcons();
  await until(() => mentionRow.children.some(c => c.dataset?.refFastMentionIcon !== undefined && c.src === 'data:image/webp;base64,ONE1'),
    'first mention cover not applied');
  // Reuse the same DOM node for a different reference in the same owner/scope.
  fiberNode.key = `reference-image:${idTwo}`;
  fiberNode.child.memoizedProps = { assetPointer: 'sediment://file_two', thumbnailAssetPointer: null };
  window.testMentions.paintIcons();
  await until(() => mentionRow.children.some(c => c.dataset?.refFastMentionIcon !== undefined && c.src === 'data:image/webp;base64,TWO2'),
    'reused suggestion row DOM node must replace cover when referenceId changes');
  assert.equal(dom.body.querySelectorAll('[data-ref-fast-mention-icon]').length, 1);

  // clearUserSession with clearIdentity: false while activeScope === null (read-only) must still remove mention icons.
  window.testSetActiveScope(null);
  window.testClearSession(999, { clearIdentity: false });
  assert.equal(dom.body.querySelectorAll('[data-ref-fast-mention-icon]').length, 0,
    'clearUserSession({ clearIdentity: false }) must remove mention icons even in read-only mode');

  // 4. syncReadOnlyRows & findReadOnlyRow defined once on ReferenceMenuController and skip redundant rebuilds.
  const counts = window.testSyncClass();
  assert.equal(counts.syncCount, 1, 'syncReadOnlyRows must not have duplicate definitions');
  assert.equal(counts.findCount, 1, 'findReadOnlyRow must not have duplicate definitions');
  const fakeRow = new dom.StubElement('div', 'Label');
  let rowRefCalls = 0;
  const fakeState = { menu: new dom.StubElement('div'), rows: [fakeRow], readOnlyRefs: new Map(), readOnlyByFile: new Map() };
  const origIsActive = window.testMenus.isActiveScope;
  const origRowRef = window.testMenus.rowReference;
  const origSnap = window.testMenus.readOnlySnapshot;
  try {
    const fixedSnap = { identity: 'user-1', scope: sKey, account: 'acc', byId: new Map(), byName: new Map() };
    window.testMenus.isActiveScope = () => false;
    window.testMenus.readOnlySnapshot = () => fixedSnap;
    window.testMenus.rowReference = () => { rowRefCalls += 1; return { id: idOne, asset_pointer: 'sediment://file_one', thumbnail_asset_pointer: null }; };
    window.testMenus.syncReadOnlyRows(fakeState, false);
    assert.equal(rowRefCalls, 1);
    window.testMenus.syncReadOnlyRows(fakeState, false);
    assert.equal(rowRefCalls, 1, 'non-forced syncReadOnlyRows with identical snapshot must skip rebuild');
    window.testMenus.syncReadOnlyRows(fakeState, true);
    assert.equal(rowRefCalls, 2, 'forced syncReadOnlyRows must rebuild even when snapshot matches');
  } finally {
    window.testMenus.isActiveScope = origIsActive;
    window.testMenus.rowReference = origRowRef;
    window.testMenus.readOnlySnapshot = origSnap;
  }
});

test('1.0.5: 읽기 전용 만료 썸네일 릴리즈·소유자 검증 자동 페인트·탭 간 saved·readOnlySnapshot·clearUserSession·paintIcons', async () => {
  const dom = createDomStub({ hidden: true });
  const db = mockDatabase();
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const expiredKey = JSON.stringify([scope, 'file_expired']);
  const itemExp = { id: 'AccountUserId_u~refimage_exp', entity_name: 'Exp', entity_type: 'asset', asset_pointer: 'sediment://file_expired', thumbnail_asset_pointer: null };

  // Build a read-only menu with a provider query whose items include a malformed row stripped by cleanReference.
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  menu._rect = { top: 0, bottom: 200, left: 0, right: 200, width: 200, height: 200 };
  const row = new dom.StubElement('div', 'Exp');
  row.setAttribute('role', 'menuitem');
  row._rect = { top: 10, bottom: 40, left: 0, right: 200, width: 200, height: 30 };
  const iconSlot = new dom.StubElement('span');
  iconSlot.setAttribute('data-leading-icon-slot', 'menu');
  row.append(iconSlot);
  menu.append(row);

  const queryItems = [itemExp, { id: 'bad_no_pointer', entity_name: 'Broken' }];
  const fakeQuery = {
    queryKey: ['chatgpt-reference-images', 'acc-1', 'ck1'],
    state: { data: queryItems, fetchStatus: 'idle', dataUpdatedAt: Date.now() },
    options: { placeholderData: [] },
    observers: [{}],
  };
  const providerFiber = {
    memoizedProps: { cacheKey: 'ck1', onRecreate: () => true, items: [] },
    updateQueue: { memoCache: { data: [[{ get: () => null, query: {}, queryClient: { getQueryCache: () => ({ findAll: () => [fakeQuery] }) } }]] } },
    return: null,
  };
  row.__reactFiber$x = { key: itemExp.id, return: providerFiber };
  dom.document.body.append(menu);

  // Also add a mention row to test paintIcons stale cover removal when mentionIconBox returns null.
  const mentionSection = new dom.StubElement('div');
  mentionSection.setAttribute('data-mention-section-id', 'reference-images');
  const mentionRow = new dom.StubElement('button');
  mentionRow.setAttribute('data-list-navigation-item', '');
  mentionRow.offsetWidth = 20; mentionRow.offsetHeight = 20;
  mentionRow._rect = { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 };
  const mSlot = new dom.StubElement('span');
  mSlot._rect = { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 };
  const mImg = new dom.StubElement('img');
  mImg._rect = { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 };
  mSlot.append(mImg);
  mentionRow.append(mSlot, 'Exp');
  const mFiber = { key: `reference-image:${itemExp.id}`, child: { memoizedProps: { assetPointer: 'sediment://file_valid', thumbnailAssetPointer: null }, child: null, sibling: null }, return: null };
  mentionRow.__reactFiber$x = mFiber;
  mentionSection.append(mentionRow);
  dom.document.body.append(mentionSection);

  let nativeExpiredFetches = 0;
  const channels = [];
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.listeners = []; channels.push(this); }
    addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn); }
    postMessage(data) {
      for (const ch of channels) if (ch !== this && ch.name === this.name) for (const fn of ch.listeners) fn({ data });
    }
  }

  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/',
    localStorage: stateStorage(),
    innerHeight: 800,
    innerWidth: 1200,
    document: {
      ...dom.document,
      querySelectorAll: selector => {
        if (selector.includes('[data-list-navigation-item]')) return [mentionRow];
        if (selector.includes('data-mention-section-id')) return [mentionSection];
        return dom.body.querySelectorAll(selector);
      },
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    KeyboardEvent: class KeyboardEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: db,
    BroadcastChannel: FakeBroadcastChannel,
    Blob,
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/backend-api/estuary/content?id=file_expired')) {
        nativeExpiredFetches += 1;
        return new Response('native-img', { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testMentions = composerMentions;',
      'window.testStored = storedThumbnails;',
      'window.testHover = hoverPreview;',
      'window.testClearSession = (seq, opts) => clearUserSession(seq, opts);',
      'window.testHydratedBuckets = hydratedOwnerBuckets;',
      'window.testRecordOwner = (u, a, o) => recordVerifiedOwner(u, a, o);',
      'window.testReadOnlyPending = readOnlyPending;',
    ],
  });
  await until(() => db.stores.has('thumbnails') && db.stores.has('catalogs'), 'IDB upgrade did not run');

  // 1. BroadcastChannel 'saved' clears previously empty hydratedOwnerBuckets so Tab 1 discovers Tab 2's catalog,
  //    AND readOnlySnapshot uses cleanOwner (ignoring stripped malformed raw items),
  //    AND updateMenus triggers scheduleMenuPaint when readOnlySnapshot updates without DOM row changes.
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-1' } });
  await new Promise(resolve => setImmediate(resolve));
  window.testMenus.updateMenus();
  const state = window.testMenus.mounted.get(menu);
  assert.ok(state, 'read-only menu must mount');
  assert.equal(state.lastReadOnlySnapshot?.scope, null, 'scope is null before catalog exists');
  assert.equal(window.testHydratedBuckets.size > 0, true, 'empty bucket cached initially');

  // Seed catalog + valid thumbnail in IDB (as if another tab saved them); expiredKey is added in step 2 below.
  const validKey = JSON.stringify([scope, 'file_valid']);
  db.stores.get('catalogs').set(scope, { key: scope, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [itemExp], next_cursor: null }] });
  db.stores.get('thumbnails').set(validKey, { key: validKey, identity: 'user-1', savedAt: Date.now(), accessedAt: Date.now(), dataUrl: 'data:image/webp;base64,VAL1' });

  let paintScheduledCount = 0;
  const origSchedPaint = window.testMenus.scheduleMenuPaint.bind(window.testMenus);
  window.testMenus.scheduleMenuPaint = st => { paintScheduledCount += 1; return origSchedPaint(st); };
  // Peer tab broadcasts 'saved'.
  const peerChannel = new FakeBroadcastChannel('reference-menu-fast-v1');
  peerChannel.postMessage({ type: 'saved', scope });
  await until(() => { window.testMenus.updateMenus(); return state.lastReadOnlySnapshot?.scope === scope; },
    'BroadcastChannel saved + cleanOwner must resolve readOnlySnapshot scope');
  assert.ok(paintScheduledCount >= 1, 'updateMenus must scheduleMenuPaint when readOnlySnapshot updates with synced=false');

  // 2. StoredThumbnails.indexScope(getAllKeys) hits expired key -> handleMenuImage parks native request ->
  //    paintVisible -> storedThumbnails.load rejects expired record AND releases parked native request!
  await until(() => !state.paintScheduled, 'scheduled paint from step 1 did not flush');
  await new Promise(resolve => setImmediate(resolve));
  db.stores.get('thumbnails').set(expiredKey, { key: expiredKey, identity: 'user-1', savedAt: 1, accessedAt: 1, dataUrl: 'data:image/webp;base64,EXP1' });
  window.testStored.indexedScopes.delete(scope);
  window.testStored.misses.delete(expiredKey);
  await window.testStored.indexScope(scope);
  assert.equal(window.testStored.knownKeys.has(expiredKey), true, 'getAllKeys populates key before record validation');
  const heldFetch = window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_expired');
  await until(() => window.testReadOnlyPending.size === 1, 'read-only request should be held');
  window.testMenus.paintVisible(state);
  const resolved = await heldFetch;
  assert.equal(await resolved.text(), 'native-img', 'rejected expired thumbnail must release held read-only native request');
  assert.equal(nativeExpiredFetches, 1);

  // 3. ComposerMentions.paintIcons removes stale cover when mentionIconBox returns null after invalidation.
  window.testMentions.paintIcons();
  await until(() => mentionRow.children.some(c => c.dataset?.refFastMentionIcon !== undefined), 'mention cover not painted');
  // Invalidate by changing referenceId AND removing the inner icon so mentionIconBox returns null.
  mFiber.key = 'reference-image:AccountUserId_u~refimage_other';
  mSlot.remove();
  window.testMentions.paintIcons();
  assert.equal(mentionRow.children.some(c => c.dataset?.refFastMentionIcon !== undefined), false,
    'stale mention cover must be removed even when mentionIconBox returns null');

  // 4. clearUserSession in read-only mode (activeScope === null) closes hoverPreview, clears memory Blob URLs, and removes menu thumbnails.
  window.testMenus.paint(row, { key: validKey, dataUrl: 'data:image/webp;base64,VAL1' }, { readOnly: true });
  window.testHover.cache.memory.put('k-ro', new Blob(['img'], { type: 'image/webp' }), Date.now());
  window.testHover.open('k-ro', itemExp, { row, state, container: menu, scope, account: 'acc-1', identity: 'user-1', stored: 'blob:ro' });
  assert.equal(dom.body.querySelectorAll('[data-ref-fast-thumbnail]').length, 1);
  assert.equal(dom.body.querySelectorAll('[data-ref-fast-icon]').length, 1);
  window.testClearSession(100, { clearIdentity: true });
  assert.equal(window.testHover.target, null, 'clearUserSession must close hoverPreview in read-only mode');
  assert.equal(window.testHover.cache.entries.size, 0, 'clearUserSession must clear hoverPreview memory cache in read-only mode');
  assert.equal(dom.body.querySelectorAll('[data-ref-fast-thumbnail]').length, 0, 'clearUserSession must remove painted thumbnails');
  assert.equal(dom.body.querySelectorAll('[data-ref-fast-icon]').length, 0, 'clearUserSession must clear data-ref-fast-icon on slots');
  assert.equal(state.readOnlyRefs.size, 0, 'clearUserSession must clear state.readOnlyRefs');
});

test('1.0.5: 변이 직후 캐시 무효화·IDB 부활 차단·handleIdentity 병렬 GET·detachedDownload·menusNeedSync·handleCatalogList 재검증', async () => {
  // 1. detachedDownload passes signal: null so aborted Request.signal is actually detached.
  let seenAborted = null;
  const abortedAc = new AbortController();
  abortedAc.abort();
  const abortedReq = new Request('https://chatgpt.com/backend-api/estuary/content?id=file_x', { signal: abortedAc.signal });
  const perform = detachedDownload((input, init) => {
    seenAborted = new Request(input, init).signal.aborted;
    return Promise.resolve(new Response('ok'));
  }, abortedReq, {});
  await perform();
  assert.equal(seenAborted, false, 'detachedDownload must pass signal: null to detach Request.signal');

  // 2. Post-mutation refetch immediately misses stale cache, concurrent dropCatalogScope blocks IDB resurrection,
  //    handleIdentity restores requestContext after higher-sequence parallel GET, and menusNeedSync catches dirty/disconnected menus.
  const dom = createDomStub();
  let releaseCatalogGetAll;
  let holdCatalogGetAll = false;
  const db = mockDatabase({
    commit: async (name, mode) => {
      if (holdCatalogGetAll && name === 'catalogs' && mode === 'readonly') {
        holdCatalogGetAll = false;
        await new Promise(resolve => { releaseCatalogGetAll = resolve; });
      }
    },
  });
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const itemV1 = { id: 'AccountUserId_u~refimage_1', entity_name: 'V1', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null };
  const itemV2 = { id: 'AccountUserId_u~refimage_2', entity_name: 'V2', entity_type: 'asset', asset_pointer: 'sediment://file_2', thumbnail_asset_pointer: null };

  let currentServerItems = [itemV1];
  let currentMeUser = 'user-1';
  let releaseMeUser2;
  let holdMeUser2 = false;

  let releaseBootstrapPage;
  let holdBootstrapPage = false;

  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-105',
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...dom.document, querySelectorAll: selector => dom.body.querySelectorAll(selector) },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    indexedDB: db,
    localStorage: stateStorage(),
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (url.endsWith('/backend-api/me')) {
        if (holdMeUser2) {
          holdMeUser2 = false;
          await new Promise(resolve => { releaseMeUser2 = resolve; });
        }
        return new Response(JSON.stringify({ id: currentMeUser }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        if (method === 'DELETE') {
          currentServerItems = [itemV2];
          return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (holdBootstrapPage) {
          holdBootstrapPage = false;
          await new Promise(resolve => { releaseBootstrapPage = resolve; });
        }
        return new Response(JSON.stringify({ items: currentServerItems, next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testCatalog = catalogController;',
      'window.testSession = cacheSession;',
      'window.testMenus = menuController;',
      'window.testNeedSync = file => menusNeedSync(file);',
      'window.testDrop = s => dropCatalogScope(s, { local: false });',
      'window.testReqCtx = () => requestContext;',
    ],
  });
  await until(() => db.stores.has('catalogs'), 'IDB upgrade did not create catalogs');
  db.stores.get('catalogs').set(scope, { key: scope, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [itemV1], next_cursor: null }] });

  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-u1', 'ChatGPT-Account-ID': 'acc-1' } });
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'initial catalog did not activate');

  // 2a. Post-mutation refetch must NOT serve stale V1 catalog.
  await window.fetch('https://chatgpt.com/backend-api/files/library/reference-images/AccountUserId_u~refimage_1', {
    method: 'DELETE',
    headers: { Authorization: 'Bearer tok-u1', 'ChatGPT-Account-ID': 'acc-1' },
  });
  const afterDelete = await window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', {
    headers: { Authorization: 'Bearer tok-u1', 'ChatGPT-Account-ID': 'acc-1' },
  }).then(r => r.json());
  assert.deepEqual(afterDelete.items.map(i => i.id), [itemV2.id], 'post-mutation refetch must not serve pre-mutation cached catalog');

  // 2b. Concurrent dropCatalogScope during loadCatalog and cachedForAccount must NOT resurrect invalidated record in memory.
  await until(() => db.stores.get('catalogs').has(scope), 'V2 catalog did not persist');
  window.testCatalog.records.delete(scope);
  const staleInvPromise = window.testCatalog.loadCatalog(scope, false);
  window.testDrop(scope);
  const loadedAfterDrop = await staleInvPromise;
  assert.equal(loadedAfterDrop, null, 'loadCatalog invalidated mid-read must return null');
  assert.equal(window.testCatalog.records.has(scope), false, 'invalidated catalog must not be resurrected into records');

  // Re-seed IDB and verify cachedForAccount also refuses to resurrect a record invalidated while getAll() is in flight.
  db.stores.get('catalogs').set(scope, { key: scope, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [itemV2], next_cursor: null }] });
  holdCatalogGetAll = true;
  const cachedAccPromise = window.testCatalog.cachedForAccount('acc-1', 'user-1');
  await until(() => releaseCatalogGetAll, 'cachedForAccount getAll did not pause');
  window.testDrop(scope);
  releaseCatalogGetAll();
  const cachedAfterDrop = await cachedAccPromise;
  assert.equal(cachedAfterDrop, null, 'cachedForAccount invalidated mid-getAll must return null');
  assert.equal(window.testCatalog.records.has(scope), false, 'cachedForAccount must not resurrect invalidated catalog into records');

  // 2c. handleIdentity user switch with a higher-sequence parallel GET resolving first must keep requestContext non-null.
  currentMeUser = 'user-2';
  holdMeUser2 = true;
  const meU2 = window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-u2', 'ChatGPT-Account-ID': 'acc-2' } });
  await until(() => releaseMeUser2, 'user-2 /me did not start');
  // Higher-sequence parallel GET resolves BEFORE /me.
  await window.fetch('https://chatgpt.com/backend-api/models', { headers: { Authorization: 'Bearer tok-u2', 'ChatGPT-Account-ID': 'acc-2' } });
  releaseMeUser2();
  await meU2;
  assert.ok(window.testReqCtx(), 'user switch must retain valid requestContext even when parallel GET resolved first');
  assert.equal(window.testReqCtx().headers.get('Authorization'), 'Bearer tok-u2');

  // 2d. handleCatalogList does NOT strand activeScope if cacheSession stops while awaiting pendingBootstrap.
  holdBootstrapPage = true;
  window.testSession.begin();
  const r1 = window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-u2', 'ChatGPT-Account-ID': 'acc-2' } });
  await until(() => releaseBootstrapPage, 'bootstrap did not pause');
  const r2 = window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-u2', 'ChatGPT-Account-ID': 'acc-2' } });
  window.testSession.stop();
  releaseBootstrapPage();
  await Promise.all([r1, r2]);
  assert.equal(window.__referenceMenuFastStatus().scopeReady, false, 'stopping cacheSession mid-bootstrap must not strand activeScope');

  // 2e. menusNeedSync detects dirtyIds/dirtyNames/dirtyRows and disconnected-menu + newly-opened-menu transitions.
  const menu1 = new dom.StubElement('div');
  menu1.setAttribute('role', 'menu');
  const menu1State = { menu: menu1, status: new dom.StubElement('div'), lastItemCount: 1, rows: [], dirtyIds: new Set(['id1']), dirtyNames: new Set(), dirtyRows: new Set() };
  const row1 = new dom.StubElement('div', 'A');
  row1.setAttribute('role', 'menuitem');
  menu1.append(row1);
  dom.document.body.append(menu1);
  window.testMenus.mounted.set(menu1, menu1State);
  assert.equal(window.testNeedSync('file_1'), true, 'menusNeedSync must return true when dirtyIds is non-empty');
  menu1State.dirtyIds.clear();
  assert.equal(window.testNeedSync('file_1'), false);
  // Disconnect menu1 (still in mountedMenus) and append a new connected menu2.
  menu1.remove();
  const menu2 = new dom.StubElement('div');
  menu2.setAttribute('role', 'menu');
  dom.document.body.append(menu2);
  assert.equal(window.testNeedSync('file_1'), true, 'menusNeedSync must detect new connected menu while old menu is disconnected');
  window.testMenus.mounted.delete(menu1);
});

test('1.0.5: Storage/ThumbnailLoader/PreviewLoader/PersistentPreviewCache/CatalogSession/ChatGPTBridge 경합 회귀', async () => {
  // 1. PreviewLoader.request with mismatched scope does NOT leak into inventory;
  //    PreviewLoader.ensure does NOT overwrite deleted entry back to 'ready'.
  let releaseFirstCommit, releaseSecondLoad, delLoads = 0, holdFirstCommit = true;
  const pQueue = new DownloadQueue(4, 2);
  const pH = previewLoaderHarness({
    queue: pQueue,
    commit: async (store, mode) => {
      if (holdFirstCommit && store === 'previews' && mode === 'readwrite') {
        holdFirstCommit = false;
        await new Promise(resolve => { releaseFirstCommit = resolve; });
      }
    },
    load: async () => {
      delLoads += 1;
      if (delLoads === 2) await new Promise(resolve => { releaseSecondLoad = resolve; });
      return new Response(new Blob(['img'], { type: 'image/png' }), { headers: { 'content-type': 'image/png' } });
    },
  });
  await assert.rejects(() => pH.loader.request(ref('wrong'), { scope: 'other-scope' }), { name: 'AbortError' });
  assert.equal(pH.loader.inventory.items.size, 0, 'mismatched scope request must not orphan entry in inventory');

  const itemDel = ref('del_race');
  const kDel = JSON.stringify(['scope-a', itemDel.id, itemDel.asset_pointer, itemDel.thumbnail_asset_pointer]);
  // Request triggers ensure -> store -> persist -> storage.put suspended mid-commit before onReady / inventory.mark.
  const reqP = pH.loader.request(itemDel, pH.transport);
  await reqP;
  await until(() => releaseFirstCommit, 'first preview commit did not suspend');
  assert.equal(pH.loader.inventory.items.get(itemDel.id)?.status, 'pending');
  // Delete kDel mid-commit: increments removals and queues storage.delete behind storage.put.
  pH.cache.delete(kDel);
  releaseFirstCommit();
  // removals guard must prevent marking 'ready' after first commit and must re-queue (triggering 2nd load).
  await until(() => releaseSecondLoad, 'delete-during-commit must re-queue preview for a second load');
  assert.equal(delLoads, 2);
  assert.equal(pH.loader.inventory.items.get(itemDel.id)?.status, 'pending', 'delete-during-commit must not mark inventory ready');
  releaseSecondLoad();
  await until(() => pH.loader.inventory.items.get(itemDel.id)?.status === 'ready' && pH.loader.tasks.size === 0, 're-queued preview did not finish');
  assert.equal(pH.database.stores.get('previews').has(kDel), true, 're-queued preview must persist to disk');
  pH.loader.reset();
  pH.cache.clear();

  // 2. PersistentPreviewCache.get swallows IDB AbortError when caller signal is NOT aborted;
  //    PersistentPreviewCache.pruneNow does NOT revoke concurrently prepared/remembered memory URL.
  let throwIdbAbort = true;
  const fakeStorage = {
    async get() { if (throwIdbAbort) throw new DOMException('Transaction aborted', 'AbortError'); return null; },
    async put() {},
    async delete() {},
    request: (_store, _mode, action) => {
      let finishTx;
      const p = new Promise(resolve => { finishTx = resolve; });
      const table = {
        getAll: () => {
          const req = { result: [{ key: JSON.stringify(['s', 'id1', 'sediment://f1', null]), scope: 's', savedAt: 1, accessedAt: 1, blob: new Blob(['old'], { type: 'image/webp' }) }], onsuccess: null };
          queueMicrotask(() => { req.onsuccess?.(); finishTx(); });
          return req;
        },
        delete() {},
      };
      action(table);
      return p;
    },
  };
  const revoked = [];
  let urlSeq = 0;
  const pCache = new PersistentPreviewCache(fakeStorage, {
    scope: () => 's',
    urls: {
      createObjectURL: () => `blob:u-${++urlSeq}`,
      revokeObjectURL: url => revoked.push(url),
    },
    resize: async blob => ({ blob, width: 10, height: 10 }),
  });
  const unAborted = new AbortController();
  const miss = await pCache.get(JSON.stringify(['s', 'id1', 'sediment://f1', null]), unAborted.signal);
  assert.equal(miss, null, 'IDB AbortError with non-aborted signal must return null instead of rethrowing');
  const keyFresh = JSON.stringify(['s', 'id1', 'sediment://f1', null]);
  const pruneP = pCache.pruneNow();
  // Concurrently put a fresh blob for keyFresh while pruneNow's transaction is running.
  const freshUrl = await pCache.put(keyFresh, new Blob(['fresh'], { type: 'image/webp' }), Date.now());
  await pruneP;
  assert.equal(freshUrl, 'blob:u-1', 'PersistentPreviewCache must use injected urls.createObjectURL');
  assert.equal(revoked.includes(freshUrl), false, 'pruneNow must not revoke URL from concurrent fresher put()');
  assert.equal(pCache.memory.get(keyFresh), freshUrl);
  pCache.clear();
  assert.equal(revoked.includes(freshUrl), true, 'clear() must revoke URL through injected urls.revokeObjectURL');

  // 3. CatalogSession.page rejects unknown cursor after complete === true.
  const cSession = new CatalogSession({
    owner: 'AccountUserId_u',
    request: async () => new Response(JSON.stringify({ items: [{ id: 'AccountUserId_u~ref_1', entity_name: 'One', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null }], next_cursor: null })),
    onPage: () => {},
    onComplete: () => {},
  });
  await cSession.start();
  assert.equal(cSession.complete, true);
  await assert.rejects(() => cSession.page('stale-cursor-from-old-session'), /already completed/);

  // 4. Storage transaction.onerror reads event.target.error (QuotaExceededError when transaction.error is null),
  //    concurrent write failures preserve lastWriteErrorDb across db1 close + connection error,
  //    quota error stays permanent even if followed by db1 error, and backgroundQueued includes previewLoader.pendingQueue.
  const db = mockDatabase();
  let failQuotaViaEvent = false;
  const origOpen = db.open.bind(db);
  let wrappedDb = null;
  db.open = (name, version) => {
    const req = origOpen(name, version);
    if (req.result && req.result !== wrappedDb) {
      wrappedDb = req.result;
      const origTx = wrappedDb.transaction.bind(wrappedDb);
      wrappedDb.transaction = (storeName, mode) => {
        const tx = origTx(storeName, mode);
        if (failQuotaViaEvent && storeName === 'thumbnails' && mode === 'readwrite') {
          failQuotaViaEvent = false;
          const origStore = tx.objectStore.bind(tx);
          tx.objectStore = s => {
            const st = origStore(s);
            st.put = () => {
              queueMicrotask(() => {
                tx.error = null; // Spec: transaction.error is null during bubbling request onerror!
                tx.onerror?.({ target: { error: new DOMException('Quota exceeded', 'QuotaExceededError') } });
              });
              return {};
            };
            return st;
          };
        }
        return tx;
      };
    }
    return req;
  };
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-105-storage',
    indexedDB: db,
    localStorage: stateStorage(),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({ items: [{ id: 'AccountUserId_u~ref_s1', entity_name: 'S1', entity_type: 'asset', asset_pointer: 'sediment://file_s1', thumbnail_asset_pointer: null }], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testStorage = storage;',
      'window.testLoader = thumbnailLoader;',
      'window.testPreview = previewLoader;',
      'window.testSession = cacheSession;',
      'window.testBridge = nativeBridge;',
    ],
  });
  await until(() => db.stores.has('thumbnails'), 'IDB upgrade did not run');
  failQuotaViaEvent = true;
  let caughtErr = null;
  try { await window.testStorage.put('thumbnails', { key: 'k', dataUrl: 'data:image/webp;base64,AA==' }); }
  catch (err) { caughtErr = err; }
  assert.equal(caughtErr?.name, 'QuotaExceededError', 'transaction.onerror must surface event.target.error');
  assert.equal(caughtErr?.cacheStorageDb, undefined, 'QuotaExceededError must not attach cacheStorageDb');

  // Concurrent write failure ordering: db1-bound error followed by connection error must preserve lastWriteErrorDb = db1.
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'acc-s' } });
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'scope did not activate');
  const scopeS = JSON.stringify(['AccountUserId_u', 'acc-s']);
  const failDb = {};
  window.testStorage.closedDbs.add(failDb);
  window.testLoader.queueThumbnail(scopeS, 'file_c1', () => {
    throw Object.assign(new Error('abort before close'), { cacheStorageFailure: true, cacheConnectionFailure: false, cacheStorageDb: failDb });
  });
  await until(() => window.__referenceMenuFastStatus().cacheStorageFailed && window.testLoader.tasks.size === 0);
  assert.equal(window.testLoader.lastWriteErrorDb, failDb);
  window.testLoader.queueThumbnail(scopeS, 'file_c2', () => {
    throw Object.assign(new Error('abort after close'), { cacheStorageFailure: true, cacheConnectionFailure: true, cacheStorageDb: failDb });
  });
  await until(() => window.testLoader.tasks.size === 0);
  assert.equal(window.testLoader.lastWriteErrorDb, failDb, 'subsequent connection failure must not wipe lastWriteErrorDb');
  window.testStorage.onReconnect();
  assert.equal(window.__referenceMenuFastStatus().cacheStorageFailed, false, 'reconnect must recover after db1-bound + connection failures');

  // backgroundQueued includes previewLoader.pendingQueue.size.
  window.testPreview.pendingQueue.set('fake-preview-key', {});
  assert.ok(window.__referenceMenuFastStatus().backgroundQueued >= 1, 'backgroundQueued must include previewLoader.pendingQueue.size');
  window.testPreview.pendingQueue.clear();
});

test('1.0.5 상태 머신: 동시 serveStoredCatalog·activeTransport 유지·좀비 cacheSession·dropCatalogScope·onOwner·크로스탭·쿠키 /me·collectedPageCounts', async () => {
  const item1 = { id: 'AccountUserId_u~refimage_1', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null };
  const item2 = { id: 'AccountUserId_u~refimage_2', entity_name: 'Two', entity_type: 'asset', asset_pointer: 'sediment://file_2', thumbnail_asset_pointer: null };
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);

  // 1. Concurrent serveStoredCatalog on cold chat: both requests hit disk cache (0 live fetches),
  //    collectedPages reflects cached page count, and activeTransport is preserved across reopens so token rotation updates it.
  let holdCatalogRead = false, releaseCatalogRead;
  const db1 = mockDatabase({
    commit: async (name, mode) => {
      if (holdCatalogRead && name === 'catalogs' && mode === 'readonly') {
        holdCatalogRead = false;
        await new Promise(resolve => { releaseCatalogRead = resolve; });
      }
    },
  });
  let serverListCalls = 0;
  let serverVerifyAuths = [];
  const channels = [];
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.listeners = []; channels.push(this); }
    addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn); }
    postMessage(data) {
      for (const ch of channels) if (ch !== this && ch.name === this.name) for (const fn of ch.listeners) fn({ data });
    }
  }
  let listMode = 'ok';
  const r1 = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-sm-1',
    innerHeight: 800,
    innerWidth: 1200,
    indexedDB: db1,
    localStorage: stateStorage(),
    BroadcastChannel: FakeBroadcastChannel,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/thumbnail_url')) {
        serverVerifyAuths.push(headers.get('Authorization'));
        return new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_1' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        serverListCalls += 1;
        if (listMode === '500') return new Response('err', { status: 500 });
        return new Response(JSON.stringify({ items: [item1, item2], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testCatalog = catalogController;',
      'window.testSession = cacheSession;',
      'window.testPreview = previewLoader;',
      'window.testLoader = thumbnailLoader;',
      'window.testTransport = () => activeTransport;',
      'window.testScope = () => activeScope;',
      'window.testDrop = (s, opts) => dropCatalogScope(s, opts);',
      'window.testHydrate = (id, acc) => hydrateVerifiedOwners(id, acc);',
      'window.testHydratedBuckets = hydratedOwnerBuckets;',
      'window.testVerifiedOwners = verifiedOwners;',
      'window.testSyncTrust = req => syncRequestIdentityTrusted(req);',
      'window.testInvalidateAcc = acc => invalidateAccountCatalogs(acc);',
    ],
  });
  await until(() => db1.stores.has('catalogs'), 'db1 upgrade failed');
  db1.stores.get('catalogs').set(scope, {
    key: scope, savedAt: Date.now(), identity: 'user-1', provisional: false,
    pages: [{ items: [item1], next_cursor: 'c2' }, { items: [item2], next_cursor: null }],
  });
  await r1.window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-v1', 'ChatGPT-Account-ID': 'acc-1' } });
  r1.window.testSession.begin();
  // Fire a second concurrent LIST_PATH while first serveStoredCatalog is in-flight.
  const [resA, resB] = await Promise.all([
    r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-v1', 'ChatGPT-Account-ID': 'acc-1' } }),
    r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-v1', 'ChatGPT-Account-ID': 'acc-1' } }),
  ]);
  assert.equal(serverListCalls, 0, 'concurrent serveStoredCatalog must serve disk cache with 0 server calls');
  assert.equal((await resA.json()).items.length, 2);
  assert.equal((await resB.json()).items.length, 2);
  assert.equal(r1.window.__referenceMenuFastStatus().collectedPages, 2, 'collectedPageCounts must reflect cached page count');

  // Reopening list must keep the SAME activeTransport instance so token rotation updates background callers.
  const firstTransport = r1.window.testTransport();
  await r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-v1', 'ChatGPT-Account-ID': 'acc-1' } });
  assert.equal(r1.window.testTransport(), firstTransport, 'same activeScope must reuse activeTransport instance');
  await r1.window.fetch('https://chatgpt.com/backend-api/models', { headers: { Authorization: 'Bearer tok-v2', 'ChatGPT-Account-ID': 'acc-1' } });
  await firstTransport.api.verify(item1.id);
  assert.equal(serverVerifyAuths.at(-1), 'Bearer tok-v2', 'reused transport must receive rotated token');

  // 2. Cookie-only /me must preserve existing identityAuth and reject foreign bearer tokens via contextAuth.
  await r1.window.fetch('https://chatgpt.com/backend-api/me');
  assert.equal(r1.window.testSyncTrust({ headers: new Headers({ Authorization: 'Bearer foreign-token' }) }), false,
    'foreign bearer token must be rejected even after cookie-only /me');
  assert.equal(r1.window.testSyncTrust({ headers: new Headers({ Authorization: 'Bearer tok-v2' }) }), true);

  // 3. dropCatalogScope(activeScope, { local: true }) symmetrically resets previewLoader.paused, referencesById, and marks needsPublish.
  r1.window.testPreview.paused = new Error('stale pause');
  r1.window.testDrop(scope, { local: true });
  assert.equal(r1.window.testPreview.paused, null, 'dropCatalogScope(local) must clear previewLoader.paused');
  assert.equal(r1.window.__referenceMenuFastStatus().catalogItems, 0, 'dropCatalogScope(local) must clear referenceIndex');
  assert.equal(r1.window.testCatalog.needsPublish, true, 'dropCatalogScope must set needsPublish so next refreshIfDue publishes');

  // 4. BroadcastChannel 'saved' clears in-memory catalogs record and invalidates in-flight empty hydrateVerifiedOwners
  //    so the post-saved hydration discovers the new owner instead of reusing the stale empty promise.
  const scopeNewOwner = JSON.stringify(['AccountUserId_newtab', 'acc-1']);
  const itemNewOwner = { id: 'AccountUserId_newtab~refimage_9', entity_name: 'New', entity_type: 'asset', asset_pointer: 'sediment://file_9', thumbnail_asset_pointer: null };
  db1.stores.get('catalogs').delete(scope);
  r1.window.testCatalog.records.set(scope, { key: scope, savedAt: 1000, identity: 'user-1', provisional: false, pages: [{ items: [item1], next_cursor: null }] });
  holdCatalogRead = true;
  const emptyHydrate = r1.window.testHydrate('user-1', 'acc-1');
  await until(() => releaseCatalogRead, 'hydrate getAll did not pause');
  // Another tab saves a catalog for AccountUserId_newtab and broadcasts 'saved'.
  db1.stores.get('catalogs').set(scopeNewOwner, { key: scopeNewOwner, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [itemNewOwner], next_cursor: null }] });
  const peer = new FakeBroadcastChannel('reference-menu-fast-v1');
  peer.postMessage({ type: 'saved', scope });
  assert.equal(r1.window.testCatalog.records.has(scope), false, 'BroadcastChannel saved must clear stale in-memory catalog record');
  releaseCatalogRead();
  assert.equal(await emptyHydrate, false, 'stale in-flight hydrate must return false');
  await until(() => r1.window.testVerifiedOwners.get(JSON.stringify(['user-1', 'acc-1']))?.has('AccountUserId_newtab'),
    'saved broadcast must start fresh hydration and discover newly saved owner instead of reusing stale empty promise');
  db1.stores.get('catalogs').delete(scopeNewOwner);

  // 5. Zombie cacheSession recovery: if running===true && activeScope===null after bootstrap 500, refreshOnOpen recovers.
  db1.stores.get('catalogs').delete(scope);
  listMode = '500';
  await r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: { Authorization: 'Bearer tok-v2', 'ChatGPT-Account-ID': 'acc-1' } });
  assert.equal(r1.window.testScope(), null);
  assert.equal(r1.window.testSession.running, true);
  listMode = 'ok';
  r1.window.testCatalog.refreshOnOpen();
  await until(() => r1.window.testScope() === scope, 'refreshOnOpen must recover zombie running=true && activeScope=null state');

  // 6. invalidateAccountCatalogs does NOT delete a catalog saved AFTER invalidateAccountCatalogs started (e.g., >500ms timeout race).
  const futureScope = JSON.stringify(['AccountUserId_future', 'acc-1']);
  db1.stores.get('catalogs').set(futureScope, {
    key: futureScope, savedAt: Date.now() + 60_000, identity: 'user-1', provisional: false, pages: [{ items: [item1], next_cursor: null }],
  });
  await r1.window.testInvalidateAcc('acc-1');
  assert.equal(db1.stores.get('catalogs').has(futureScope), true, 'invalidateAccountCatalogs must not delete catalog saved after startedAt');

  // 7. onOwner provisional promotion bumps invalidations on oldScope and catalogEpoch, preventing stale serveStoredCatalog rollback.
  const provScope = JSON.stringify(['user-1', 'acc-1']);
  db1.stores.get('catalogs').set(provScope, { key: provScope, savedAt: Date.now(), identity: 'user-1', provisional: true, pages: [{ items: [], next_cursor: null }] });
  let releasePage2;
  const provApi = {
    list: async cursor => {
      if (cursor === 'p2') {
        await new Promise(resolve => { releasePage2 = resolve; });
        return new Response(JSON.stringify({ items: [item1], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ items: [], next_cursor: 'p2' }), { headers: { 'Content-Type': 'application/json' } });
    },
  };
  r1.window.testSession.stop();
  r1.window.testSession.begin();
  await until(() => r1.window.testScope() === provScope || r1.window.testScope() === scope);
  const beforeInv = r1.window.testCatalog.invalidations.get(provScope) || 0;
  const sess = r1.window.testCatalog.startCatalogSession({ scope: provScope, api: provApi, identity: 'user-1', provisional: true }, { items: [], next_cursor: 'p2' }, { provisional: true });
  await until(() => releasePage2, 'provisional page 2 did not pause');
  releasePage2();
  await sess.done;
  assert.ok((r1.window.testCatalog.invalidations.get(provScope) || 0) > beforeInv, 'onOwner must bump invalidations on oldScope');
});

test('1.0.5 상태 머신: 재연결 후 최종 시도 cacheReconnected·readScope 재시도·unavailable 에러 정리·StoredThumbnails/PersistentPreviewCache 세대 격리', async () => {
  // 1. PersistentPreviewCache.delete across clear() must not let older generation delete clear newer generation's invalidated entry.
  let releaseDel1, releaseDel2, delCalls = 0;
  const fakeStor = {
    async delete() {
      delCalls += 1;
      if (delCalls === 1) await new Promise(resolve => { releaseDel1 = resolve; });
      else if (delCalls === 2) await new Promise(resolve => { releaseDel2 = resolve; });
    },
    async get() { return null; },
    async put() {},
    request: async () => [],
  };
  const pCache = new PersistentPreviewCache(fakeStor, { scope: () => 's', identity: () => 'u' });
  pCache.delete('k1');
  await until(() => releaseDel1, 'first delete did not start');
  pCache.clear();
  pCache.delete('k1');
  assert.equal(pCache.invalidated.has('k1'), true);
  releaseDel1();
  await until(() => releaseDel2, 'second delete did not start');
  assert.equal(pCache.invalidated.has('k1'), true, 'older generation delete completion must not remove newer generation invalidated key');
  releaseDel2();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pCache.invalidated.has('k1'), false, 'second delete completion must clear invalidated key');

  // 2. PreviewLoader.ensure & ThumbnailLoader.startTask recover from cacheReconnected on the 3rd (final) attempt without pausing;
  //    ThumbnailCache.readScope retries on reconnected db2 when db1 rejects after onReconnect;
  //    Storage.connect reconnect clears stale 'unavailable' errors;
  //    StoredThumbnails.load & indexScope respect generation / deleteScope isolation.
  const dom = createDomStub();
  const origCreateEl = dom.document.createElement;
  dom.document.createElement = tag => {
    const el = origCreateEl(tag);
    if (tag === 'canvas') {
      el.getContext = () => ({ drawImage() {} });
      el.toDataURL = () => 'data:image/webp;base64,OK1234';
    }
    return el;
  };
  let failOpen = false;
  const db = mockDatabase();
  const origOpen = db.open.bind(db);
  db.open = (name, version) => {
    if (failOpen) {
      const req = { error: new DOMException('Blocked', 'UnknownError') };
      queueMicrotask(() => req.onerror?.());
      return req;
    }
    return origOpen(name, version);
  };
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-sm-2',
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...dom.document, querySelectorAll: s => dom.body.querySelectorAll(s) },
    indexedDB: db,
    localStorage: stateStorage(),
    Blob,
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({ items: [{ id: 'AccountUserId_u~refimage_1', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null }], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(new Blob(['img'], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } });
    },
    expose: [
      'window.testStorage = storage;',
      'window.testThumbCache = thumbnailCache;',
      'window.testLoader = thumbnailLoader;',
      'window.testPreview = previewLoader;',
      'window.testStored = storedThumbnails;',
      'window.testSession = cacheSession;',
      'window.testClearSession = seq => clearUserSession(seq, { clearIdentity: false });',
      'window.testSetUser = u => { userId = u; };',
    ],
  });
  await until(() => db.stores.has('thumbnails'), 'db upgrade failed');
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'acc-1' } });
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'scope did not activate');
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);

  // 2a. Stale 'unavailable' error is cleared on reconnect.
  const oldDb = window.testStorage.db;
  window.testStorage.disconnect(oldDb);
  failOpen = true;
  await assert.rejects(() => window.testStorage.get('catalogs', 'missing'));
  assert.equal(window.testStorage.lastError?.reason, 'unavailable');
  failOpen = false;
  await window.testStorage.connect(true);
  assert.equal(window.testStorage.lastError, null, 'reconnect must clear stale unavailable errors from storage.errors');

  // 2b. ThumbnailCache.readScope retries on reconnected db2 when stale db1 rejects after onReconnect.
  const thumbKey = JSON.stringify([scope, 'file_reconn']);
  db.stores.get('thumbnails').set(thumbKey, { key: thumbKey, identity: 'user-1', savedAt: Date.now(), accessedAt: Date.now(), dataUrl: 'data:image/webp;base64,RECONN' });
  const origReq = window.testStorage.request.bind(window.testStorage);
  let failReadOnce = true;
  window.testStorage.request = (store, mode, action, retry) => {
    if (failReadOnce && store === 'thumbnails' && mode === 'readonly') {
      failReadOnce = false;
      const err = new DOMException('Aborted', 'AbortError');
      err.cacheConnectionFailure = true;
      err.cacheReconnected = true;
      err.cacheStorageDb = {};
      return Promise.reject(err);
    }
    return origReq(store, mode, action, retry);
  };
  await window.testThumbCache.readScope(scope);
  assert.ok(window.testThumbCache.memory.has(thumbKey), 'readScope must retry on already-reconnected DB and populate memory');

  // 2c. Final-attempt (3rd attempt) cacheReconnected in ThumbnailLoader.startTask recovers without permanently pausing.
  let dlCalls = 0;
  let putFailsOnce = true;
  const origPut = window.testStorage.put.bind(window.testStorage);
  window.testStorage.put = (store, value) => {
    if (putFailsOnce && store === 'thumbnails' && value.key === JSON.stringify([scope, 'file_final'])) {
      putFailsOnce = false;
      const err = new DOMException('Aborted', 'AbortError');
      err.cacheConnectionFailure = true;
      err.cacheReconnected = true;
      err.cacheStorageDb = {};
      return Promise.reject(err);
    }
    return origPut(store, value);
  };
  window.testLoader.queueThumbnail(scope, 'file_final', async () => {
    dlCalls += 1;
    if (dlCalls <= 2) return new Response('err', { status: 503 });
    return new Response(new Blob(['img'], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } });
  });
  await until(() => window.testLoader.completed.has(JSON.stringify([scope, 'file_final'])), 'final-attempt cacheReconnected must recover via 1-time retry');
  assert.equal(window.__referenceMenuFastStatus().cacheStorageFailed, false, 'final-attempt cacheReconnected must not permanently pause cache');

  // 2d. StoredThumbnails.load in-flight across clear() must NOT poison new user's misses; indexScope across deleteScope must NOT add keys.
  let releaseGet, releaseKeys;
  window.testStorage.get = () => new Promise(resolve => { releaseGet = () => resolve(null); });
  window.testStorage.request = (store, mode) => {
    if (store === 'thumbnails' && mode === 'readonly') {
      return new Promise(resolve => { releaseKeys = () => resolve([JSON.stringify([scope, 'file_stale_idx'])]); });
    }
    return origReq(store, mode);
  };
  const keyM = JSON.stringify([scope, 'file_switch']);
  const loadP = window.testStored.load(keyM);
  await until(() => releaseGet, 'StoredThumbnails.load did not pause');
  const idxP = window.testStored.indexScope(scope);
  await until(() => releaseKeys, 'StoredThumbnails.indexScope did not pause');
  window.testStored.clear();
  releaseGet();
  releaseKeys();
  await Promise.all([loadP, idxP]);
  assert.equal(window.testStored.misses.has(keyM), false, 'load from prior generation must not poison misses after clear()');
  assert.equal(window.testStored.knownKeys.has(JSON.stringify([scope, 'file_stale_idx'])), false, 'indexScope from prior generation must not populate knownKeys after clear()');
});

test('1.0.5 상태 머신: 닫힌 popover 재오픈 컨트롤·리스너·refreshOnOpen·menusNeedSync·ChatGPTBridge·pointerdown·ComposerMentions onerror', async () => {
  const dom = createDomStub();
  const db = mockDatabase();
  const item1 = { id: 'AccountUserId_u~refimage_1', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null };
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);

  // Build trigger button and a reusable [popover] menu element.
  const button = new dom.StubElement('button');
  button.setAttribute('aria-label', 'View 1 reference');
  button.setAttribute('aria-controls', 'pop-menu-1');
  button.setAttribute('aria-expanded', 'false');
  dom.document.body.append(button);

  let popoverOpen = true;
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('id', 'pop-menu-1');
  menu.setAttribute('popover', 'manual');
  const origMatches = menu.matches.bind(menu);
  menu.matches = sel => sel === '[popover]:not(:popover-open)' ? !popoverOpen : origMatches(sel);
  let removedListeners = 0;
  menu.removeEventListener = (type, fn) => {
    const list = menu.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) { list.splice(idx, 1); removedListeners += 1; }
  };
  const row = new dom.StubElement('div', 'One');
  row.setAttribute('role', 'menuitem');
  let onRecreateResolve, onRecreateCalls = 0;
  const fakeQuery = { queryKey: ['chatgpt-reference-images', 'acc-1', 'ck1'], state: { data: [item1], fetchStatus: 'idle', dataUpdatedAt: Date.now() }, options: { placeholderData: [] }, observers: [{}] };
  const providerFiber = {
    memoizedProps: { cacheKey: 'ck1', onRecreate: () => { onRecreateCalls += 1; return new Promise(resolve => { onRecreateResolve = resolve; }); }, items: [item1] },
    updateQueue: { memoCache: { data: [[{ get: () => null, query: {}, queryClient: { getQueryCache: () => ({ findAll: () => [fakeQuery] }), setQueryData() {} } }]] } },
    return: null,
  };
  row.__reactFiber$x = { key: item1.id, return: providerFiber };
  menu.append(row);
  dom.document.body.append(menu);

  let nativeImgFetches = 0;
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-sm-3',
    innerHeight: 800,
    innerWidth: 1200,
    document: {
      ...dom.document,
      querySelectorAll: s => dom.body.querySelectorAll(s),
      getElementById: id => id === 'pop-menu-1' ? menu : null,
    },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    KeyboardEvent: class KeyboardEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    indexedDB: db,
    localStorage: stateStorage(),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({ items: [item1], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/backend-api/estuary/content')) { nativeImgFetches += 1; return new Response('img', { status: 200, headers: { 'content-type': 'image/png' } }); }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testBridge = nativeBridge;',
      'window.testCatalog = catalogController;',
      'window.testSession = cacheSession;',
      'window.testMentions = composerMentions;',
      'window.testInventory = inventory;',
      'window.testPending = pendingRequests;',
      'window.testLoader = thumbnailLoader;',
      'window.testNeedSync = file => menusNeedSync(file);',
      'window.testSetScope = s => setScope(s);',
    ],
  });
  await until(() => db.stores.has('catalogs'), 'db upgrade failed');
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'acc-1' } });
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'scope did not activate');

  // 1. Popover open -> close -> reopen removes old .ref-fast-controls & listeners (no duplicates), and trigger click calls refreshOnOpen().
  window.testMenus.updateMenus();
  assert.equal(menu.children.filter(c => c.className === 'ref-fast-controls').length, 1);
  popoverOpen = false;
  // menusNeedSync must ignore the closed popover even before updateMenus runs!
  const openMenu2 = new dom.StubElement('div');
  openMenu2.setAttribute('role', 'menu');
  dom.document.body.append(openMenu2);
  assert.equal(window.testNeedSync('file_1'), true, 'menusNeedSync must ignore closed popover and detect newly opened menu');
  openMenu2.remove();

  window.testMenus.updateMenus();
  assert.equal(window.testMenus.mounted.has(menu), false, 'closed popover must unmount');
  assert.equal(menu.children.filter(c => c.className === 'ref-fast-controls').length, 0, 'closing popover must remove .ref-fast-controls');
  assert.ok(removedListeners >= 7, 'closing popover must detach all menu listeners');

  let refreshOpens = 0;
  const origRefreshOnOpen = window.testCatalog.refreshOnOpen.bind(window.testCatalog);
  window.testCatalog.refreshOnOpen = () => { refreshOpens += 1; return origRefreshOnOpen(); };
  dom.document.emit('click', { target: button });
  assert.equal(refreshOpens, 1, 'clicking trigger button while controlled popover is closed must call refreshOnOpen()');

  popoverOpen = true;
  window.testMenus.updateMenus();
  assert.equal(menu.children.filter(c => c.className === 'ref-fast-controls').length, 1, 'reopening popover must mount exactly one .ref-fast-controls');

  // 2. pointerdown on fast-selection row must NOT prematurely set bypassUntil or fire native image release; must clear readOnlyHover.
  window.testMenus.readOnlyHover = { row, state: window.testMenus.mounted.get(menu) };
  window.testBridge.bypassUntil = 0;
  dom.document.emit('pointerdown', { type: 'pointerdown', button: 0, target: row, preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(window.testBridge.bypassUntil, 0, 'pointerdown on fast-selection row must not prematurely set bypassUntil');
  assert.equal(window.testMenus.readOnlyHover, null, 'beforeReferenceSelection must clear readOnlyHover');

  // 3. pruneSelection aborts un-invoked selection when popover closes; superseded onRecreate must not clobber newer selection notice/aria-busy.
  window.testBridge.selection = { controller: new AbortController(), menu, invoked: false };
  popoverOpen = false;
  window.testBridge.pruneSelection();
  assert.equal(window.testBridge.selection, null, 'pruneSelection must abort un-invoked selection on closed popover');

  popoverOpen = true;
  window.testMenus.updateMenus();
  const st = window.testMenus.mounted.get(menu);
  let escapeDispatched = 0;
  st.input.dispatchEvent = () => { escapeDispatched += 1; };
  const origTransport = { scope, api: { verify: async () => new Response(JSON.stringify({ thumbnail_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_1' }), { headers: { 'Content-Type': 'application/json' } }) } };
  const sel1 = window.testBridge.selectOneReference(st, row, { cacheKey: 'ck1', reference: item1 }, origTransport);
  await until(() => onRecreateResolve, 'onRecreate did not start');
  // Simulate newer selection replacing this.selection while sel1's onRecreate is still pending.
  const newerNotice = { text: 'new', detail: 'new', tokens: [{ icon: 'send', busy: true }], messageKey: 'sendingRegeneration' };
  const newerOp = { controller: new AbortController(), menu, invoked: true };
  window.testBridge.selection = newerOp;
  st.notice = newerNotice;
  st.menu.setAttribute('aria-busy', 'true');
  onRecreateResolve(true);
  await sel1;
  assert.equal(st.notice, newerNotice, 'superseded onRecreate must not overwrite or clear newer selection notice');
  assert.equal(st.menu.getAttribute('aria-busy'), 'true', 'superseded onRecreate must not strip aria-busy from active selection');
  assert.equal(escapeDispatched, 0, 'superseded onRecreate must not dispatch Escape');
  window.testBridge.selection = null;
  // Verify non-superseded selection DOES dispatch Escape (proving KeyboardEvent stub is active).
  onRecreateResolve = null;
  const sel2 = window.testBridge.selectOneReference(st, row, { cacheKey: 'ck1', reference: item1 }, origTransport);
  await until(() => onRecreateResolve, 'non-superseded onRecreate did not start');
  onRecreateResolve(true);
  await sel2;
  assert.equal(escapeDispatched, 1, 'non-superseded onRecreate must dispatch Escape via KeyboardEvent');

  // 4. ComposerMentions.cover img.onerror in active mode resets inventory to pending, clears pendingRequests cachedKey, and re-queues thumbnail.
  const host = new dom.StubElement('span');
  host._rect = { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 };
  const box = new dom.StubElement('span');
  box._rect = { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 };
  host.append(box);
  const k1 = JSON.stringify([scope, 'file_1']);
  window.testLoader.tasks.clear();
  window.testLoader.pendingQueue.clear();
  window.testInventory.mark('file_1', 'ready');
  const fakeJob = { scope, file: 'file_1', checking: true, cachedKey: k1 };
  window.testPending.add(fakeJob);
  window.testMentions.cover(host, box, k1, 'data:image/webp;base64,BROKEN');
  const coverImg = host.children.find(c => c.dataset?.refFastMentionIcon !== undefined);
  assert.ok(coverImg, 'cover img not created');
  coverImg.onerror();
  assert.equal(window.testInventory.items.get(item1.id)?.status, 'pending', 'cover onerror must mark inventory pending');
  assert.equal(fakeJob.cachedKey, null, 'cover onerror must reset pendingRequests cachedKey');
  assert.equal(window.testLoader.tasks.has(k1) || window.testLoader.pendingQueue.has(k1), true,
    'cover onerror must re-queue thumbnail download');
  window.testPending.delete(fakeJob);
});

test('1.0.5 코어 감사 회귀: bootstrapCatalog 동시 변이/invalidate·resolveCatalogRoot 배리어·미검증 소유자·needsPublish·BroadcastChannel saved', async () => {
  const itemA = { id: 'AccountUserId_u~refimage_a', entity_name: 'Alpha', entity_type: 'asset', asset_pointer: 'sediment://file_a', thumbnail_asset_pointer: null };
  const itemB = { id: 'AccountUserId_u~refimage_b', entity_name: 'Beta', entity_type: 'asset', asset_pointer: 'sediment://file_b', thumbnail_asset_pointer: null };
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);

  // 1. In-flight bootstrapCatalog vs concurrent mutation (POST) and BroadcastChannel('invalidate'):
  //    aborts pre-mutation bootstrap, prevents stale commit/broadcast, and prevents post-mutation coalescing onto stale bootstrap.
  const channels = [];
  const broadcasts = [];
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.listeners = []; channels.push(this); }
    addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn); }
    postMessage(data) {
      broadcasts.push(data);
      for (const ch of channels) if (ch !== this && ch.name === this.name) for (const fn of ch.listeners) fn({ data });
    }
  }
  const db1 = mockDatabase();
  let bootstrapCalls = 0;
  let holdFirstBootstrap = true;
  let firstBootstrapSignal = null;
  let releaseFirstBootstrap = null;
  let serverItems = [itemA];
  let listMode = 'ok';
  const r1 = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-core-1',
    innerHeight: 800,
    innerWidth: 1200,
    indexedDB: db1,
    localStorage: stateStorage(),
    BroadcastChannel: FakeBroadcastChannel,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const pathname = new URL(url).pathname;
      const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const signal = init?.signal || (input instanceof Request ? input.signal : undefined);
      if (pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (pathname === '/backend-api/files/library/reference-images') {
        if (method === 'POST') {
          serverItems = [itemA, itemB];
          return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        bootstrapCalls += 1;
        if (holdFirstBootstrap) {
          holdFirstBootstrap = false;
          firstBootstrapSignal = signal;
          await new Promise((resolve, reject) => {
            releaseFirstBootstrap = resolve;
            signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        if (listMode === '500') return new Response('err', { status: 500 });
        return new Response(JSON.stringify({ items: serverItems, next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testCatalog = catalogController;',
      'window.testSession = cacheSession;',
      'window.testPendingBootstrap = () => pendingBootstrap;',
      'window.testSetScope = s => setScope(s);',
      'window.testMenus = menuController;',
    ],
  });
  await until(() => db1.stores.has('catalogs'), 'db1 upgrade failed');
  const authHeaders = { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-1' };
  await r1.window.fetch('https://chatgpt.com/backend-api/me', { headers: authHeaders });
  r1.window.testSession.begin();
  await until(() => firstBootstrapSignal, 'initial bootstrapCatalog did not start');
  assert.ok(r1.window.testPendingBootstrap(), 'pendingBootstrap must be active while first page is in flight');

  // Mutation completes while pre-mutation bootstrap is in flight.
  await r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images', { method: 'POST', headers: authHeaders });
  assert.equal(firstBootstrapSignal.aborted, true, 'mutation must abort in-flight bootstrapController.signal');
  assert.equal(r1.window.testPendingBootstrap(), null, 'mutation must clear pendingBootstrap so post-mutation GET cannot coalesce');

  // Post-mutation GET must start a fresh bootstrap and return [itemA, itemB].
  const postMutBody = await r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: authHeaders }).then(r => r.json());
  assert.deepEqual(postMutBody.items.map(i => i.id), [itemA.id, itemB.id], 'post-mutation GET must see fresh list');
  await until(() => db1.stores.get('catalogs').get(scope)?.pages?.[0]?.items?.length === 2, 'fresh post-mutation catalog did not save');

  // Part B: BroadcastChannel('invalidate') during in-flight bootstrapCatalog also aborts & clears pendingBootstrap without setting catalogError.
  db1.stores.get('catalogs').delete(scope);
  r1.window.testSetScope(null);
  r1.window.testCatalog.records.clear();
  broadcasts.length = 0;
  holdFirstBootstrap = true;
  firstBootstrapSignal = null;
  const staleReq = r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: authHeaders });
  await until(() => firstBootstrapSignal, 'second bootstrap did not pause');
  const peer = new FakeBroadcastChannel('reference-menu-fast-v1');
  peer.postMessage({ type: 'invalidate', scope });
  assert.equal(firstBootstrapSignal.aborted, true, 'BroadcastChannel invalidate must abort in-flight bootstrapController');
  assert.equal(r1.window.testPendingBootstrap(), null, 'BroadcastChannel invalidate must clear pendingBootstrap');
  await staleReq;
  assert.equal(r1.window.__referenceMenuFastStatus().catalogFetchFailed, false, 'aborted stale bootstrap must not set catalogError');
  assert.equal(r1.window.testCatalog.records.has(scope), false, 'aborted stale bootstrap must not write to catalogs');
  assert.equal(db1.stores.get('catalogs').has(scope), false, 'aborted stale bootstrap must not write to IDB');
  assert.equal(broadcasts.some(m => m.type === 'saved'), false, 'aborted stale bootstrap must not broadcast saved');

  // 2. catalogController.needsPublish survives a failed Session #1 after invalidation and publishes on Session #2;
  //    BroadcastChannel('saved') reloads IDB record so refreshIfDue honors catalogRefreshMinutes without ping-pong.
  const dom = createDomStub();
  let publishedItems = null;
  const fakeQuery = { queryKey: ['chatgpt-reference-images', 'acc-1', 'ck1'], state: { data: [itemA], fetchStatus: 'idle' }, options: {}, observers: [{}] };
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  const row = new dom.StubElement('div', 'Alpha');
  row.setAttribute('role', 'menuitem');
  row.__reactFiber$x = {
    key: itemA.id,
    return: {
      memoizedProps: { cacheKey: 'ck1', onRecreate: () => true, items: [itemA] },
      updateQueue: { memoCache: { data: [[{ get: () => null, query: {}, queryClient: { getQueryCache: () => ({ findAll: () => [fakeQuery] }), setQueryData: (_k, data) => { publishedItems = data; fakeQuery.state.data = data; } } }]] } },
      return: null,
    },
  };
  menu.append(row);
  r1.window.testMenus.mounted.set(menu, { menu, rows: [row], filteredRows: [row], references: new Map(), rowsByFile: new Map(), details: new Map(), status: new dom.StubElement('small') });

  // Bootstrap fresh [itemA] first so activeScope === scope.
  serverItems = [itemA];
  await r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: authHeaders });
  await until(() => r1.window.testCatalog.records.has(scope), 'catalog did not activate');

  // Peer broadcasts 'invalidate' -> sets needsPublish = true and clears indexed/records.
  peer.postMessage({ type: 'invalidate', scope });
  assert.equal(r1.window.testCatalog.needsPublish, true);

  // Session #1 fails with 500 -> needsPublish MUST remain true!
  listMode = '500';
  r1.window.testCatalog.refreshOnOpen();
  await until(() => r1.window.testCatalog.sessions.get(scope)?.failed === true, 'Session #1 did not fail');
  assert.equal(r1.window.testCatalog.needsPublish, true, 'failed Session #1 must not clear needsPublish');

  // Session #2 succeeds with [itemA, itemB] -> MUST publish to React Query and then clear needsPublish.
  listMode = 'ok';
  serverItems = [itemA, itemB];
  publishedItems = null;
  r1.window.testCatalog.refreshOnOpen();
  await until(() => r1.window.testCatalog.sessions.get(scope)?.complete === true, 'Session #2 did not complete');
  assert.deepEqual([...(publishedItems || []).map(i => i.id)], [itemA.id, itemB.id], 'Session #2 must publish updated catalog after Session #1 failure');
  assert.equal(r1.window.testCatalog.needsPublish, false, 'needsPublish must clear after onComplete publishes');

  // Verify setScope(null) clears needsPublish.
  r1.window.testCatalog.needsPublish = true;
  r1.window.testSetScope(null);
  assert.equal(r1.window.testCatalog.needsPublish, false, 'setScope(null) must clear needsPublish');

  // Re-activate scope for BroadcastChannel 'saved' ping-pong test.
  serverItems = [itemA];
  await r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: authHeaders });
  await until(() => r1.window.testCatalog.records.has(scope), 're-activation failed');
  const callsBeforeSaved = bootstrapCalls;
  broadcasts.length = 0;
  publishedItems = null;
  // Another tab saves [itemA, itemB] to IDB and broadcasts 'saved'.
  const peerSavedAt = Date.now() - 5000;
  db1.stores.get('catalogs').set(scope, { key: scope, savedAt: peerSavedAt, identity: 'user-1', provisional: false, pages: [{ items: [itemA, itemB], next_cursor: null }] });
  peer.postMessage({ type: 'saved', scope });
  await until(() => r1.window.testCatalog.records.get(scope)?.savedAt === peerSavedAt, 'saved handler must reload fresh record from IDB');
  assert.deepEqual([...(publishedItems || []).map(i => i.id)], [itemA.id, itemB.id], 'saved handler must publish reloaded record to mounted menu');
  // Opening the menu now must honor catalogRefreshMinutes: 0 live fetches and 0 ping-pong broadcasts!
  r1.window.testCatalog.refreshOnOpen();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bootstrapCalls, callsBeforeSaved, 'refreshIfDue must use IDB-reloaded record without live refetch');
  assert.equal(broadcasts.filter(m => m.type === 'saved').length, 1, 'tab must not ping-pong saved broadcast back');

  // 2b. Closed-menu cross-tab 'saved' (both standalone and after 'invalidate') keeps needsPublish=true until menu opens,
  //     then updateMenus() publishes fresh catalog to React Query with 0 live fetches.
  r1.window.testMenus.mounted.delete(menu);
  fakeQuery.state.data = [itemA];
  publishedItems = null;
  const standaloneSavedAt = peerSavedAt + 1000;
  db1.stores.get('catalogs').set(scope, { key: scope, savedAt: standaloneSavedAt, identity: 'user-1', provisional: false, pages: [{ items: [itemA, itemB], next_cursor: null }] });
  peer.postMessage({ type: 'saved', scope });
  await until(() => r1.window.testCatalog.records.get(scope)?.savedAt === standaloneSavedAt, 'closed-menu saved must reload IDB record');
  assert.equal(r1.window.testCatalog.needsPublish, true, 'closed-menu saved must keep needsPublish=true until a menu opens');
  assert.equal(publishedItems, null);
  const callsBeforeClosedOpen = bootstrapCalls;
  r1.window.testMenus.mounted.set(menu, { menu, rows: [row], filteredRows: [row], references: new Map(), rowsByFile: new Map(), details: new Map(), status: new dom.StubElement('small') });
  r1.window.testMenus.updateMenus();
  r1.window.testCatalog.refreshOnOpen();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...(publishedItems || []).map(i => i.id)], [itemA.id, itemB.id], 'opening menu after closed-menu saved must publish to React Query');
  assert.equal(r1.window.testCatalog.needsPublish, false, 'needsPublish must clear once publish applies to mounted menu');
  assert.equal(bootstrapCalls, callsBeforeClosedOpen, 'opening menu after closed-menu saved must make 0 live fetches');

  // Closed-menu 'invalidate' followed by 'saved' (backgroundCatalogs.get(scope) is undefined) must also publish on open with 0 live fetches.
  r1.window.testMenus.mounted.delete(menu);
  fakeQuery.state.data = [itemA];
  publishedItems = null;
  peer.postMessage({ type: 'invalidate', scope });
  assert.equal(r1.window.testCatalog.sessions.has(scope), false);
  const afterInvSavedAt = standaloneSavedAt + 1000;
  db1.stores.get('catalogs').set(scope, { key: scope, savedAt: afterInvSavedAt, identity: 'user-1', provisional: false, pages: [{ items: [itemA, itemB], next_cursor: null }] });
  peer.postMessage({ type: 'saved', scope });
  await until(() => r1.window.testCatalog.records.get(scope)?.savedAt === afterInvSavedAt, 'post-invalidate saved must reload IDB record');
  assert.equal(r1.window.testCatalog.needsPublish, true);
  r1.window.testMenus.mounted.set(menu, { menu, rows: [row], filteredRows: [row], references: new Map(), rowsByFile: new Map(), details: new Map(), status: new dom.StubElement('small') });
  r1.window.testMenus.updateMenus();
  r1.window.testCatalog.refreshOnOpen();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...(publishedItems || []).map(i => i.id)], [itemA.id, itemB.id], 'opening menu after closed-menu invalidate+saved must publish to React Query');
  assert.equal(r1.window.testCatalog.needsPublish, false);
  assert.equal(bootstrapCalls, callsBeforeClosedOpen, 'opening menu after closed-menu invalidate+saved must make 0 live fetches');
  r1.window.testMenus.mounted.delete(menu);

  // 2c. Prior bootstrapCatalog 500 (catalogError=true) must NOT disable cacheSession.start's 1-time retry when recovered begin() is aborted by concurrent mutation.
  r1.window.testSession.stop();
  db1.stores.get('catalogs').delete(scope);
  r1.window.testCatalog.records.clear();
  listMode = '500';
  r1.window.testSession.begin();
  await until(() => r1.window.__referenceMenuFastStatus().catalogFetchFailed === true && !r1.window.testSession.running,
    'prior 500 startup failure did not leave catalogError=true');
  listMode = 'ok';
  serverItems = [itemA];
  holdFirstBootstrap = true;
  firstBootstrapSignal = null;
  r1.window.testSession.begin();
  await until(() => firstBootstrapSignal, 'recovered bootstrapCatalog did not start');
  assert.equal(r1.window.__referenceMenuFastStatus().catalogFetchFailed, false, 'bootstrapCatalog entry must clear stale catalogError');
  await r1.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images', { method: 'POST', headers: authHeaders });
  assert.equal(firstBootstrapSignal.aborted, true);
  await until(() => r1.window.__referenceMenuFastStatus().scopeReady && db1.stores.get('catalogs').get(scope)?.pages?.[0]?.items?.length === 2,
    'cacheSession.start must retry after mutation abort even following a prior startup 500');
  assert.equal(r1.window.testSession.running, true);
  assert.equal(r1.window.__referenceMenuFastStatus().catalogFetchFailed, false);
  r1.window.testSession.stop();

  // 3. resolveCatalogRoot microtask barrier: handleMenuImage waiter resumes ONLY AFTER readOnlyCatalog & syncReadOnlyRows complete.
  const domRo = createDomStub();
  let holdRoRead = false, releaseRoRead = null;
  const dbRo = mockDatabase({
    commit: async (name, mode) => {
      if (holdRoRead && name === 'catalogs' && mode === 'readonly') {
        holdRoRead = false;
        await new Promise(resolve => { releaseRoRead = resolve; });
      }
    },
  });
  let liveRoImgFetches = 0;
  const roMenu = new domRo.StubElement('div');
  roMenu.setAttribute('role', 'menu');
  const roRow = new domRo.StubElement('div');
  roRow.setAttribute('role', 'menuitem');
  roRow.append('Alpha');
  roMenu.append(roRow);
  domRo.document.body.append(roMenu);
  const rRo = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/',
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...domRo.document, querySelectorAll: s => domRo.body.querySelectorAll(s) },
    NodeFilter: domRo.NodeFilter,
    Element: domRo.StubElement,
    indexedDB: dbRo,
    localStorage: stateStorage(),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/backend-api/estuary/content?id=file_a')) { liveRoImgFetches += 1; return new Response('live-img', { status: 200 }); }
      return new Response(JSON.stringify({ items: [], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testReadOnlyPending = readOnlyPending;',
      'window.testCancelRo = () => cancelReadOnlyPending();',
      'window.testPendingRoot = () => pendingCatalogRoot;',
    ],
  });
  await until(() => dbRo.stores.has('catalogs') && dbRo.stores.has('thumbnails'), 'dbRo upgrade failed');
  dbRo.stores.get('catalogs').set(scope, { key: scope, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [itemA], next_cursor: null }] });
  const thumbKeyA = JSON.stringify([scope, 'file_a']);
  dbRo.stores.get('thumbnails').set(thumbKeyA, { key: thumbKeyA, identity: 'user-1', savedAt: Date.now(), accessedAt: Date.now(), dataUrl: 'data:image/webp;base64,RO1' });
  await rRo.window.fetch('https://chatgpt.com/backend-api/me', { headers: authHeaders });
  // Mount roMenu with lastItemCount === 1 and empty readOnlyByFile (so menusNeedSync returns false!).
  const roState = rRo.window.testMenus.addSearch(roMenu);
  roState.lastItemCount = 1;
  roState.rows = [roRow];
  roState.readOnlyRefs.clear();
  roState.readOnlyByFile.clear();
  holdRoRead = true;
  const roListP = rRo.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: authHeaders });
  await until(() => releaseRoRead && rRo.window.testPendingRoot(), 'serveCatalogReadOnly did not pause inside resolveCatalogRoot');
  const roImgP = rRo.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_a');
  roImgP.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  releaseRoRead();
  await roListP;
  await until(() => rRo.window.testReadOnlyPending.size === 1, 'handleMenuImage waiter must hold request after resolveCatalogRoot syncs rows');
  assert.equal(liveRoImgFetches, 0, 'resolveCatalogRoot barrier must prevent microtask race live network fetch');
  rRo.window.testCancelRo();
  await assert.rejects(roImgP, { name: 'AbortError' });

  // 4. Owner-unverified rows in paintVisible + handleMenuImage + ThumbnailLoader.pumpImages no-deadlock safety net.
  const domOwn = createDomStub();
  const dbOwn = mockDatabase();
  const unverifiedRef = { id: 'AccountUserId_real~refimage_unver', entity_name: 'Unver', entity_type: 'asset', asset_pointer: 'sediment://file_unver', thumbnail_asset_pointer: null };
  let liveMetaCalls = 0, liveImgCalls = 0;
  const ownMenu = new domOwn.StubElement('div');
  ownMenu.setAttribute('role', 'menu');
  const ownRow = new domOwn.StubElement('div', 'Unver');
  ownRow.setAttribute('role', 'menuitem');
  const ownQuery = { queryKey: ['chatgpt-reference-images', 'acc-1', 'ck-own'], state: { data: [unverifiedRef], fetchStatus: 'idle' }, options: {}, observers: [{}] };
  ownRow.__reactFiber$x = {
    key: unverifiedRef.id,
    return: {
      memoizedProps: { cacheKey: 'ck-own', onRecreate: () => true, items: [unverifiedRef] },
      updateQueue: { memoCache: { data: [[{ get: () => null, query: {}, queryClient: { getQueryCache: () => ({ findAll: () => [ownQuery] }), setQueryData() {} } }]] } },
      return: null,
    },
  };
  ownMenu.append(ownRow);
  domOwn.document.body.append(ownMenu);
  const rOwn = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-core-own',
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...domOwn.document, querySelectorAll: s => domOwn.body.querySelectorAll(s) },
    NodeFilter: domOwn.NodeFilter,
    Element: domOwn.StubElement,
    indexedDB: dbOwn,
    localStorage: stateStorage(),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({ items: [], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/backend-api/files/download/file_unver')) {
        liveMetaCalls += 1;
        return new Response(JSON.stringify({ download_url: 'https://oaiusercontent.com/ok' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/backend-api/estuary/content?id=file_unver')) {
        liveImgCalls += 1;
        return new Response(new Blob(['img'], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testSession = cacheSession;',
      'window.testLoader = thumbnailLoader;',
      'window.testScope = () => activeScope;',
      'window.testSources = referenceSources;',
      'window.testWaitMenuImg = (f, s, d, sc, k, p) => waitForMenuImage(f, s, d, sc, k, p);',
    ],
  });
  await until(() => dbOwn.stores.has('catalogs') && dbOwn.stores.has('thumbnails'), 'dbOwn upgrade failed');
  await rOwn.window.fetch('https://chatgpt.com/backend-api/me', { headers: authHeaders });
  rOwn.window.testSession.begin();
  // Empty initial catalog activates provisional scope ["user-1","acc-1"].
  const provScope = JSON.stringify(['user-1', 'acc-1']);
  await until(() => rOwn.window.testScope() === provScope, 'provisional scope did not activate');

  const ownState = rOwn.window.testMenus.addSearch(ownMenu);
  ownState.rows = [ownRow];
  ownState.filteredRows = [ownRow];
  rOwn.window.testMenus.paintVisible(ownState);
  assert.equal(ownState.references.has(ownRow), false, 'paintVisible must not bind owner-mismatched row into state.references');
  assert.equal(ownState.rowsByFile.has('file_unver'), false, 'paintVisible must not bind owner-mismatched row into state.rowsByFile');
  assert.equal(rOwn.window.testSources.has('file_unver'), false, 'paintVisible must not populate referenceSources for owner-mismatched row');

  // Even if rowsByFile/references were somehow populated with an owner-mismatched row, handleMenuImage must pass through.
  ownState.references.set(ownRow, unverifiedRef);
  ownState.rowsByFile.set('file_unver', new Set([ownRow]));
  const metaRes = await rOwn.window.fetch('https://chatgpt.com/backend-api/files/download/file_unver?download_intent=false&inline=true');
  assert.equal(metaRes.ok, true);
  assert.equal(liveMetaCalls, 1, 'owner-unverified metadata fetch must pass through without deadlock');
  const imgRes = await rOwn.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_unver');
  assert.equal(imgRes.ok, true);
  assert.equal(liveImgCalls, 1, 'owner-unverified image fetch must pass through');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dbOwn.stores.get('thumbnails').has(JSON.stringify([provScope, 'file_unver'])), false,
    'owner-unverified image fetch must not cache under provisional scope');

  // Directly verify ThumbnailLoader.pumpImages releases uncached download=null metadata jobs instead of deadlocking.
  let orphanPerformCalls = 0;
  const orphanP = rOwn.window.testWaitMenuImg('file_orphan', undefined, null, provScope, 'metadata', async () => {
    orphanPerformCalls += 1;
    return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
  });
  rOwn.window.testLoader.pumpImages();
  const orphanRes = await orphanP;
  assert.equal(orphanPerformCalls, 1, 'pumpImages must release uncached download=null job via releaseNativeImages');
  assert.equal((await orphanRes.json()).ok, true);
  rOwn.window.testSession.stop();
});

test('1.0.5 UI 감사 회귀: selectOneReference passThrough 폴백·닫힌 popover 완전 정리/비동기 가드/toggle/FocusGate·preview top-layer·catalogError·readOnly 재연결·handleMenuImage', async () => {
  const item1 = { id: 'AccountUserId_u~refimage_1', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null };
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const authHeaders = { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-1' };

  // 1. selectOneReference passThrough fallback row.click() must NOT be swallowed by beforeReferenceSelection;
  //    closed [popover] unmount cleans thumbnails/icon/hidden/readOnly state; async paint guards;
  //    mount() capture-phase toggle listener; ReferenceFocusGate.active() respects closed popover;
  //    .ref-fast-preview uses popover="manual" + showPopover/hidePopover + inset:auto; margin:0;.
  const dom = createDomStub({ hidden: false });
  const head = new dom.StubElement('head');
  dom.document.head = head;
  let popoverOpen = true;
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('popover', 'manual');
  const origMenuMatches = menu.matches.bind(menu);
  menu.matches = sel => sel === '[popover]:not(:popover-open)' ? !popoverOpen : origMenuMatches(sel);

  const row = new dom.StubElement('div', 'One');
  row.setAttribute('role', 'menuitem');
  const iconSlot = new dom.StubElement('span');
  iconSlot.setAttribute('data-leading-icon-slot', 'menu');
  row.append(iconSlot);
  const fakeQuery = { queryKey: ['chatgpt-reference-images', 'acc-1', 'ck1'], state: { data: [item1], fetchStatus: 'idle', dataUpdatedAt: Date.now() }, options: {}, observers: [{}] };
  row.__reactFiber$x = {
    key: item1.id,
    return: {
      memoizedProps: { cacheKey: 'ck1', onRecreate: () => true, items: [item1] },
      updateQueue: { memoCache: { data: [[{ get: () => null, query: {}, queryClient: { getQueryCache: () => ({ findAll: () => [fakeQuery] }), setQueryData() {} } }]] } },
      return: null,
    },
  };
  menu.append(row);
  dom.document.body.append(menu);

  // Track showPopover / hidePopover on .ref-fast-preview box.
  let previewShowCalls = 0, previewHideCalls = 0, previewIsOpen = false;
  const origCreateEl = dom.document.createElement;
  dom.document.createElement = tag => {
    const el = origCreateEl(tag);
    if (tag === 'div') {
      el.showPopover = () => { previewShowCalls += 1; previewIsOpen = true; };
      el.hidePopover = () => { previewHideCalls += 1; previewIsOpen = false; };
      const baseMatches = el.matches.bind(el);
      el.matches = sel => sel === ':popover-open' ? previewIsOpen : baseMatches(sel);
    }
    return el;
  };

  const frames = [];
  let holdThumbRead = false, releaseThumbRead = null;
  const db = mockDatabase({
    commit: async (name, mode) => {
      if (holdThumbRead && name === 'thumbnails' && mode === 'readonly') {
        holdThumbRead = false;
        await new Promise(resolve => { releaseThumbRead = resolve; });
      }
    },
  });
  let verifyUrl = 'https://chatgpt.com/backend-api/estuary/content?id=file_1';
  let nativeReleaseCalls = 0;
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-ui-1',
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...dom.document, querySelectorAll: s => dom.body.querySelectorAll(s) },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    HTMLImageElement: dom.StubElement,
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => frames.push(fn),
    window: { addEventListener() {}, removeEventListener() {}, setInterval: null, clearInterval() {} },
    indexedDB: db,
    localStorage: stateStorage(),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/thumbnail_url')) return new Response(JSON.stringify({ thumbnail_url: verifyUrl }), { headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({ items: [item1], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/backend-api/estuary/content')) {
        nativeReleaseCalls += 1;
        return new Response('img', { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testBridge = nativeBridge;',
      'window.testSession = cacheSession;',
      'window.testHover = hoverPreview;',
      'window.testFocusGate = focusGate;',
      'window.testThumbCache = thumbnailCache;',
      'window.testWaitImg = (f, s, d, sc, k, p) => waitForMenuImage(f, s, d, sc, k, p);',
      'window.testSetScope = s => setScope(s);',
    ],
  });
  await until(() => db.stores.has('catalogs') && db.stores.has('thumbnails'), 'db upgrade failed');
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: authHeaders });
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'scope did not activate');
  window.testMenus.updateMenus();
  const state = window.testMenus.mounted.get(menu);
  assert.ok(state, 'popover menu must mount');

  // 1a. Verify .ref-fast-preview CSS has inset:auto and margin:0, and showPopover/hidePopover are invoked.
  const styleEl = head.children.find(c => c.tagName === 'STYLE');
  assert.ok(styleEl?.textContent.includes('.ref-fast-preview { position:fixed; inset:auto; margin:0;'),
    '.ref-fast-preview CSS must enforce inset:auto; margin:0; for top-layer popover positioning');
  window.testMenus.showHoverPreview({ key: 'k-prev', reference: item1, context: { row, state, container: menu, scope }, status: 'loading', url: null });
  assert.equal(window.testMenus.previewPanel.box.getAttribute('popover'), 'manual', '.ref-fast-preview must set popover="manual"');
  assert.equal(previewShowCalls, 1, 'showing hover preview must call showPopover()');
  assert.equal(previewIsOpen, true);
  window.testHover.close();
  assert.equal(previewHideCalls, 1, 'hiding hover preview must call hidePopover()');
  assert.equal(previewIsOpen, false);
  assert.equal(window.testMenus.previewPanel.box.hidden, true);

  // 1b. selectOneReference passThrough fallback row.click() must NOT be blocked by beforeReferenceSelection!
  await until(() => !window.testMenus.scheduled, 'initial schedule');
  window.testThumbCache.memory.set(JSON.stringify([scope, 'file_1']), { key: JSON.stringify([scope, 'file_1']), identity: 'user-1', savedAt: Date.now(), accessedAt: Date.now(), dataUrl: 'data:image/webp;base64,CACHED1', persisted: true });
  verifyUrl = 'https://chatgpt.com/backend-api/estuary/content?id=file_MISMATCH';
  let fallbackBlocked = false, fallbackNativeRan = false;
  row.click = () => {
    const ev = {
      type: 'click', button: 0, target: row,
      preventDefault() { fallbackBlocked = true; },
      stopImmediatePropagation() { fallbackBlocked = true; },
    };
    dom.document.emit('click', ev);
    if (!fallbackBlocked) fallbackNativeRan = true;
  };
  const heldReq = window.testWaitImg('file_1', undefined, async () => {
    nativeReleaseCalls += 1;
    return new Response('released-img', { status: 200 });
  }, scope, 'image');
  window.testBridge.bypassUntil = 0;
  const beforeFallbacks = window.__referenceMenuFastStatus().fastFallbacks;
  dom.document.emit('click', { type: 'click', button: 0, target: row, preventDefault() {}, stopImmediatePropagation() {} });
  await until(() => window.__referenceMenuFastStatus().fastFallbacks === beforeFallbacks + 1, 'fallback did not trigger');
  assert.equal(fallbackBlocked, false, 'passThrough fallback row.click() must NOT be swallowed by beforeReferenceSelection');
  assert.equal(fallbackNativeRan, true, 'native click handler must receive passThrough fallback row.click()');
  assert.ok(window.testBridge.bypassUntil > Date.now() - 1000, 'passThrough fallback must set bypassUntil');
  const releasedRes = await heldReq;
  assert.equal(await releasedRes.text(), 'released-img', 'passThrough fallback must release held native images');

  // Meanwhile, a non-passThrough user click while another selection is active IS still blocked.
  window.testBridge.selection = { controller: new AbortController(), menu, invoked: false };
  let secondClickBlocked = false;
  dom.document.emit('click', { type: 'click', button: 0, target: row, preventDefault() { secondClickBlocked = true; }, stopImmediatePropagation() { secondClickBlocked = true; } });
  assert.equal(secondClickBlocked, true, 'non-passThrough click during active selection must still be blocked');
  window.testBridge.selection = null;

  // 1c. Closed [popover] unmount cleanup + async paint guard + capture toggle listener + ReferenceFocusGate.active().
  const tKey = JSON.stringify([scope, 'file_1']);
  window.testMenus.paint(row, { key: tKey, dataUrl: 'data:image/webp;base64,P1' });
  row.hidden = true;
  state.readOnlyRefs.set(row, item1);
  state.readOnlyByFile.set('file_1', new Set([row]));
  state.lastReadOnlySnapshot = { scope };
  assert.equal(menu.querySelectorAll('[data-ref-fast-thumbnail]').length, 1);
  assert.equal(menu.querySelectorAll('[data-ref-fast-icon]').length, 1);

  // Schedule a deferred paint AND an in-flight async cachedThumbnail read before closing the popover.
  // (Notice row.hidden must be false during paintVisible so visibleRows includes row, then set true right after!)
  row.hidden = false;
  window.testMenus.scheduleMenuPaint(state);
  window.testThumbCache.memory.set(tKey, { key: tKey, identity: 'user-1', savedAt: Date.now(), accessedAt: Date.now(), dataUrl: 'data:image/webp;base64,ASYNC1', persisted: true });
  window.testThumbCache.load = new Promise(resolve => { releaseThumbRead = resolve; });
  window.testMenus.paintVisible(state);
  row.hidden = true;

  // Close popover (without data-state="closed") -> ReferenceFocusGate.active() must immediately return false!
  popoverOpen = false;
  assert.equal(window.testFocusGate.active(menu), false, 'ReferenceFocusGate.active must return false for closed [popover] menu');
  assert.equal(window.testFocusGate.keeps(menu, { relatedTarget: null }), false, 'ReferenceFocusGate.keeps must allow blur on closed popover');

  // Dispatch capture-phase toggle event on menu -> must schedule updateMenus(); toggle on preview tooltip must NOT schedule.
  window.testMenus.scheduled = false;
  dom.document.emit('toggle', { type: 'toggle', target: window.testMenus.previewPanel.box });
  assert.equal(window.testMenus.scheduled, false, 'toggle on non-menu tooltip popover must not trigger schedule()');
  dom.document.emit('toggle', { type: 'toggle', target: menu });
  assert.equal(window.testMenus.scheduled, true, 'capture-phase toggle on [role="menu"] must trigger schedule()');

  // Also test wrapper [popover] containing [role="menu"].
  const wrapperPopover = new dom.StubElement('div');
  const innerMenu = new dom.StubElement('div');
  innerMenu.setAttribute('role', 'menu');
  wrapperPopover.append(innerMenu);
  window.testMenus.scheduled = false;
  dom.document.emit('toggle', { type: 'toggle', target: wrapperPopover });
  assert.equal(window.testMenus.scheduled, true, 'capture-phase toggle on container holding [role="menu"] must trigger schedule()');

  // Unmount closed popover via updateMenus() -> must strip thumbnails, refFastIcon, row.hidden, readOnly maps.
  window.testMenus.updateMenus();
  assert.equal(window.testMenus.mounted.has(menu), false);
  assert.equal(menu.querySelectorAll('[data-ref-fast-thumbnail]').length, 0, 'closed popover cleanup must remove painted thumbnails');
  assert.equal(menu.querySelectorAll('[data-ref-fast-icon]').length, 0, 'closed popover cleanup must delete dataset.refFastIcon');
  assert.equal(row.hidden, false, 'closed popover cleanup must reset row.hidden on connected menu items');
  assert.equal(state.readOnlyRefs.size, 0, 'closed popover cleanup must clear readOnlyRefs');
  assert.equal(state.readOnlyByFile.size, 0, 'closed popover cleanup must clear readOnlyByFile');
  assert.equal(state.lastReadOnlySnapshot, null, 'closed popover cleanup must clear lastReadOnlySnapshot');

  // Flush queued rAF paint and suspended async IDB read -> MUST NOT paint into closed/unmounted popover!
  while (frames.length) frames.shift()();
  releaseThumbRead();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(menu.querySelectorAll('[data-ref-fast-thumbnail]').length, 0, 'async paintVisible/scheduleMenuPaint must not paint into unmounted/closed popover');
  window.testSession.stop();

  // 2. showStatus() includes catalogError when !isActiveScope(), and setScope(null) / route change resets it unconditionally.
  const domErr = createDomStub();
  const errMenu = new domErr.StubElement('div');
  errMenu.setAttribute('role', 'menu');
  const errRow = new domErr.StubElement('div', 'One');
  errRow.setAttribute('role', 'menuitem');
  errMenu.append(errRow);
  domErr.document.body.append(errMenu);
  const loc = { href: 'https://chatgpt.com/c/chat-err-1', origin: 'https://chatgpt.com' };
  const rErr = loadRuntime({
    managed: true,
    location: loc,
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...domErr.document, querySelectorAll: s => domErr.body.querySelectorAll(s) },
    NodeFilter: domErr.NodeFilter,
    Element: domErr.StubElement,
    indexedDB: mockDatabase(),
    localStorage: stateStorage(),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) return new Response('err', { status: 500 });
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testSession = cacheSession;',
      'window.testSetScope = s => setScope(s);',
      'window.testSyncRoute = () => syncChatRoute();',
    ],
  });
  await rErr.window.fetch('https://chatgpt.com/backend-api/me', { headers: authHeaders });
  const errState = rErr.window.testMenus.addSearch(errMenu);
  errState.rows = [errRow];
  rErr.window.testSession.begin();
  await until(() => rErr.window.__referenceMenuFastStatus().catalogFetchFailed === true && !rErr.window.testSession.running,
    'bootstrap 500 must leave catalogError=true even after cacheSession.resume failed-start cancel');
  rErr.window.testMenus.showStatus(errState);
  assert.ok(errState.status.textContent.includes('☷!'), 'showStatus must render catalogFailed (☷!) when !isActiveScope()');

  // Unconditional reset in setScope(null) even when activeScope is already null.
  rErr.window.testSetScope(null);
  assert.equal(rErr.window.__referenceMenuFastStatus().catalogFetchFailed, false, 'setScope(null) must unconditionally clear catalogError');
  rErr.window.testMenus.showStatus(errState);
  assert.equal(errState.status.textContent.includes('☷!'), false, 'status bar must clear ☷! after setScope(null)');

  // Fail again and navigate to another chat -> syncChatRoute clears stale catalogError.
  rErr.window.testSession.begin();
  await until(() => rErr.window.__referenceMenuFastStatus().catalogFetchFailed === true && !rErr.window.testSession.running);
  loc.href = 'https://chatgpt.com/c/chat-err-2';
  rErr.window.testSyncRoute();
  assert.equal(rErr.window.__referenceMenuFastStatus().catalogFetchFailed, false, 'navigating away must clear stale catalogError');

  // 3. readOnlySnapshot reconnect re-hydration (same items array reference) + handleMenuImage read-only abort & misses races.
  const domRec = createDomStub();
  let failOpen = true;
  let holdCatalogRo = false, releaseCatalogRo = null;
  const dbRec = mockDatabase({
    commit: async (name, mode) => {
      if (holdCatalogRo && name === 'catalogs' && mode === 'readonly') {
        holdCatalogRo = false;
        await new Promise(resolve => { releaseCatalogRo = resolve; });
      }
    },
  });
  const origRecOpen = dbRec.open.bind(dbRec);
  dbRec.open = (name, version) => {
    if (failOpen) {
      const req = { error: new DOMException('Unavailable', 'UnknownError') };
      queueMicrotask(() => req.onerror?.());
      return req;
    }
    return origRecOpen(name, version);
  };
  const sharedItems = [item1];
  const recMenu = new domRec.StubElement('div');
  recMenu.setAttribute('role', 'menu');
  const recRow = new domRec.StubElement('div', 'One');
  recRow.setAttribute('role', 'menuitem');
  const recQuery = { queryKey: ['chatgpt-reference-images', 'acc-1', 'ck-rec'], state: { data: sharedItems, fetchStatus: 'idle' }, options: {}, observers: [{}] };
  recRow.__reactFiber$x = {
    key: item1.id,
    return: {
      memoizedProps: { cacheKey: 'ck-rec', onRecreate: () => true, items: sharedItems },
      updateQueue: { memoCache: { data: [[{ get: () => null, query: {}, queryClient: { getQueryCache: () => ({ findAll: () => [recQuery] }), setQueryData() {} } }]] } },
      return: null,
    },
  };
  recMenu.append(recRow);
  domRec.document.body.append(recMenu);

  let roMissLiveFetches = 0;
  const rRec = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/',
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...domRec.document, querySelectorAll: s => domRec.body.querySelectorAll(s) },
    NodeFilter: domRec.NodeFilter,
    Element: domRec.StubElement,
    indexedDB: dbRec,
    localStorage: stateStorage(),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/backend-api/estuary/content?id=file_1')) { roMissLiveFetches += 1; return new Response('live-ro', { status: 200 }); }
      return new Response(JSON.stringify({ items: [], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testStorage = storage;',
      'window.testStored = storedThumbnails;',
      'window.testReadOnlyPending = readOnlyPending;',
      'window.testPendingRoot = () => pendingCatalogRoot;',
    ],
  });
  await rRec.window.fetch('https://chatgpt.com/backend-api/me', { headers: authHeaders });
  rRec.window.testMenus.updateMenus();
  const recState = rRec.window.testMenus.mounted.get(recMenu);
  assert.equal(rRec.window.testMenus.readOnlySnapshot(recState)?.scope, null, 'snapshot scope is null while IDB is down');

  // IDB comes back online with stored catalog -> storage.connect(true) runs onReconnect() -> hydrates verified owners!
  failOpen = false;
  await rRec.window.testStorage.connect(true);
  dbRec.stores.get('catalogs').set(scope, { key: scope, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [item1], next_cursor: null }] });
  // Trigger another reconnect after catalog exists to prove storage.onReconnect() re-hydrates & invalidates nativeSnapshots authKey.
  const conn1 = rRec.window.testStorage.db;
  rRec.window.testStorage.disconnect(conn1);
  await rRec.window.testStorage.connect(true);
  await until(() => rRec.window.testMenus.readOnlySnapshot(recState)?.scope === scope,
    'storage.onReconnect must re-hydrate verifiedOwners and invalidate nativeSnapshots cache for the same items array');

  // 3b. handleMenuImage read-only post-pendingCatalogRoot abort check (does NOT call updateMenus or hasScopeKey after abort).
  rRec.window.testMenus.syncReadOnlyRows(recState, true);
  let updateCallsDuringAbort = 0, hasScopeKeyCallsDuringAbort = 0;
  const origUpdateMenus = rRec.window.testMenus.updateMenus.bind(rRec.window.testMenus);
  rRec.window.testMenus.updateMenus = () => { updateCallsDuringAbort += 1; return origUpdateMenus(); };
  const origHasScopeKey = rRec.window.testStored.hasScopeKey.bind(rRec.window.testStored);
  rRec.window.testStored.hasScopeKey = key => { hasScopeKeyCallsDuringAbort += 1; return origHasScopeKey(key); };
  holdCatalogRo = true;
  const roRootP = rRec.window.fetch('https://chatgpt.com/backend-api/files/library/reference-images?limit=50', { headers: authHeaders });
  await until(() => releaseCatalogRo && rRec.window.testPendingRoot(), 'serveCatalogReadOnly did not pause');
  const abortCtrl = new AbortController();
  const abortedImgP = rRec.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_1', { signal: abortCtrl.signal });
  await new Promise(resolve => setImmediate(resolve));
  abortCtrl.abort();
  releaseCatalogRo();
  await assert.rejects(abortedImgP, { name: 'AbortError' });
  await roRootP;
  assert.equal(updateCallsDuringAbort, 0, 'aborted read-only image request must not call updateMenus after pendingCatalogRoot');
  assert.equal(hasScopeKeyCallsDuringAbort, 0, 'aborted read-only image request must not call hasScopeKey after pendingCatalogRoot');
  rRec.window.testMenus.updateMenus = origUpdateMenus;

  // 3c. handleMenuImage read-only post-hasScopeKey misses check (prevents stranding in readOnlyPending).
  const key1 = JSON.stringify([scope, 'file_1']);
  rRec.window.testStored.hasScopeKey = async key => {
    // Simulate storedThumbnails.load(key) marking key as a miss during the microtask yield of hasScopeKey!
    const result = true;
    queueMicrotask(() => rRec.window.testStored.misses.add(key));
    return result;
  };
  const missRes = await rRec.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_1');
  assert.equal(await missRes.text(), 'live-ro', 'read-only fetch must fall through to network when misses.has(key) flips during await');
  assert.equal(roMissLiveFetches, 1);
  assert.equal(rRec.window.testReadOnlyPending.size, 0, 'must not strand request in readOnlyPending after miss');
  rRec.window.testStored.hasScopeKey = origHasScopeKey;
  assert.equal(rRec.window.testStored.misses.has(key1), true);

  // 3d. Async read-only paintVisible .then() guard: closing/unmounting popover before storedThumbnails.load resolves must NOT paint.
  const recSlot = new domRec.StubElement('span');
  recSlot.setAttribute('data-leading-icon-slot', 'menu');
  recRow.append(recSlot);
  let releaseRoThumb = null;
  const origRoLoad = rRec.window.testStored.load.bind(rRec.window.testStored);
  rRec.window.testStored.load = () => new Promise(resolve => {
    releaseRoThumb = () => resolve({ key: key1, dataUrl: 'data:image/webp;base64,ROASYNC' });
  });
  rRec.window.testMenus.paintVisible(recState);
  await until(() => releaseRoThumb, 'read-only storedThumbnails.load did not pause');
  rRec.window.testMenus.mounted.delete(recMenu);
  releaseRoThumb();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recMenu.querySelectorAll('[data-ref-fast-thumbnail]').length, 0,
    'async read-only paintVisible must not paint into unmounted menu');
  rRec.window.testStored.load = origRoLoad;
});

test('1.0.5 Storage·로더 감사 회귀: Storage 닫힌 연결/재연결 태깅·PreviewLoader 3차 재연결·permanentWriteError', async () => {
  // End-to-end Storage.request closing-connection probe AND this.db !== db cacheReconnected tagging using upgraded mockDatabase,
  // plus PreviewLoader.ensure 3rd-attempt cacheReconnected retry,
  // plus ThumbnailLoader permanentWriteError surviving subsequent db1-bound and connection failures.
  let commitBehavior = null;
  let holdReconnCommit = false, releaseReconnCommit = null;
  const db = mockDatabase({
    commit: async (name, mode, conn) => {
      if (commitBehavior === 'close-and-abort' && name === 'thumbnails' && mode === 'readwrite') {
        commitBehavior = null;
        conn.close();
        throw new DOMException('Transaction aborted during close', 'AbortError');
      }
      if (holdReconnCommit && name === 'thumbnails' && mode === 'readwrite') {
        holdReconnCommit = false;
        await new Promise((_resolve, reject) => {
          releaseReconnCommit = () => reject(new DOMException('Old db aborted', 'AbortError'));
        });
      }
    },
  });
  const fastTimeout = (fn, ms, ...args) => setTimeout(fn, Math.min(ms || 0, 5), ...args);
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-storage-e2e',
    indexedDB: db,
    localStorage: stateStorage(),
    Blob,
    setTimeout: fastTimeout,
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({ items: [{ id: 'AccountUserId_u~ref_p1', entity_name: 'P1', entity_type: 'asset', asset_pointer: 'sediment://file_p1', thumbnail_asset_pointer: null }], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(new Blob(['img'], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } });
    },
    expose: [
      'window.testStorage = storage;',
      'window.testLoader = thumbnailLoader;',
      'window.testPreview = previewLoader;',
      'window.testSession = cacheSession;',
      'window.testTransport = () => activeTransport;',
    ],
  });
  await until(() => db.stores.has('thumbnails') && db.stores.has('previews'), 'db upgrade failed');

  // 2a. End-to-end Storage.request closing-connection probe (db.close() mid-commit -> InvalidStateError probe -> disconnect).
  const dbConn1 = await window.testStorage.connect();
  commitBehavior = 'close-and-abort';
  let probeErr = null;
  try { await window.testStorage.put('thumbnails', { key: 'k-close', dataUrl: 'data:image/webp;base64,AA==' }); }
  catch (e) { probeErr = e; }
  assert.equal(probeErr?.cacheConnectionFailure, true, 'closing-connection probe must tag cacheConnectionFailure');
  assert.equal(probeErr?.cacheStorageDb, dbConn1, 'closing-connection error must record closing db instance');
  assert.equal(window.testStorage.db, null, 'closing-connection probe must disconnect db');
  assert.equal(window.testStorage.closedDbs.has(dbConn1), true, 'closing-connection probe must record db in closedDbs');

  // 2b. End-to-end Storage.request this.db !== db cacheReconnected tagging (real distinct db2 from upgraded mockDatabase).
  const dbConn2 = await window.testStorage.connect(true);
  assert.notEqual(dbConn2, dbConn1, 'upgraded mockDatabase must return distinct db instances per open()');
  holdReconnCommit = true;
  const stalePutP = window.testStorage.put('thumbnails', { key: 'k-reconn', dataUrl: 'data:image/webp;base64,BB==' });
  await until(() => releaseReconnCommit, 'tx on dbConn2 did not pause');
  dbConn2.onversionchange();
  const dbConn3 = await window.testStorage.connect(true);
  assert.notEqual(dbConn3, dbConn2, 'reconnect must open fresh dbConn3');
  releaseReconnCommit();
  let reconnErr = null;
  try { await stalePutP; }
  catch (e) { reconnErr = e; }
  assert.equal(reconnErr?.cacheConnectionFailure, true, 'this.db !== db must tag cacheConnectionFailure');
  assert.equal(reconnErr?.cacheReconnected, true, 'this.db !== db with active dbConn3 must tag cacheReconnected=true');
  assert.equal(reconnErr?.cacheStorageDb, dbConn2);

  // 2c. PreviewLoader.ensure 3rd-attempt cacheReconnected retry recovers without pausing!
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'acc-p' } });
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady, 'scope did not activate');
  const scopeP = JSON.stringify(['AccountUserId_u', 'acc-p']);
  const pItem = { id: 'AccountUserId_u~ref_p3', entity_name: 'P3', entity_type: 'asset', asset_pointer: 'sediment://file_p3', thumbnail_asset_pointer: null };
  const pKey = JSON.stringify([scopeP, pItem.id, pItem.asset_pointer, pItem.thumbnail_asset_pointer]);
  let previewDlCalls = 0, previewPutFailsOnce = true;
  const origPut = window.testStorage.put.bind(window.testStorage);
  window.testStorage.put = (store, value) => {
    if (previewPutFailsOnce && store === 'previews' && value.key === pKey) {
      previewPutFailsOnce = false;
      const err = new DOMException('Aborted on old db', 'AbortError');
      err.cacheConnectionFailure = true;
      err.cacheReconnected = true;
      err.cacheStorageDb = dbConn2;
      return Promise.reject(err);
    }
    return origPut(store, value);
  };
  window.testPreview.cache.resize = async blob => ({ blob, width: 48, height: 48 });
  window.testPreview.load = async () => {
    previewDlCalls += 1;
    if (previewDlCalls <= 2) return new Response('err', { status: 503 });
    return new Response(new Blob(['img'], { type: 'image/png' }), { status: 200, headers: { 'content-type': 'image/png' } });
  };
  window.testPreview.register(scopeP, pItem, window.testTransport());
  await until(() => window.testPreview.inventory.items.get(pItem.id)?.status === 'ready',
    'PreviewLoader.ensure 3rd-attempt cacheReconnected must recover via 1-time retry');
  assert.equal(window.testPreview.paused, null, 'PreviewLoader.ensure 3rd-attempt cacheReconnected must not pause previewLoader');
  assert.equal(previewDlCalls, 4, '2x 503 + 3rd attempt put-fail + 1-time reconnected retry = 4 loads');
  window.testStorage.put = origPut;

  // 2d. ThumbnailLoader permanentWriteError stays permanent across concurrent db1/db2 and quota/db1/conn failures (hitting L3647-3651)!
  const staleDb1 = {}, staleDb2 = {};
  window.testStorage.closedDbs.add(staleDb1);
  window.testStorage.closedDbs.add(staleDb2);
  // First verify two concurrent non-connection failures on DIFFERENT closed DBs promote to permanentWriteError via L3647-3651.
  for (const f of ['file_d1', 'file_d2']) window.testLoader.visibleFiles.add(f);
  let rejD1, rejD2, ranD1 = 0, ranD2 = 0;
  window.testLoader.queueThumbnail(scopeP, 'file_d1', () => {
    ranD1 += 1;
    return new Promise((_res, rej) => { rejD1 = () => rej(Object.assign(new Error('db1 error'), { cacheStorageFailure: true, cacheConnectionFailure: false, cacheStorageDb: staleDb1 })); });
  });
  window.testLoader.queueThumbnail(scopeP, 'file_d2', () => {
    ranD2 += 1;
    return new Promise((_res, rej) => { rejD2 = () => rej(Object.assign(new Error('db2 error'), { cacheStorageFailure: true, cacheConnectionFailure: false, cacheStorageDb: staleDb2 })); });
  });
  await until(() => rejD1 && rejD2, 'concurrent db1/db2 downloads did not enter task.download');
  assert.equal(ranD1, 1);
  assert.equal(ranD2, 1);
  rejD1();
  await until(() => window.__referenceMenuFastStatus().cacheStorageFailed && window.testLoader.lastWriteErrorDb === staleDb1);
  assert.equal(window.testLoader.permanentWriteError, false);
  rejD2();
  await until(() => window.testLoader.tasks.size === 0);
  assert.equal(window.testLoader.permanentWriteError, true, 'concurrent distinct-DB write failure must set permanentWriteError');
  assert.equal(window.testLoader.lastWriteErrorDb, null);
  window.testStorage.onReconnect();
  assert.equal(window.__referenceMenuFastStatus().cacheStorageFailed, true, 'reconnect must NOT lift distinct-DB permanentWriteError');

  // Reset write-failure state cleanly via scope re-activation, then test concurrent quota + db1-bound + connection failures!
  window.testSession.stop();
  window.testSession.begin();
  await until(() => window.__referenceMenuFastStatus().scopeReady && !window.__referenceMenuFastStatus().cacheStorageFailed, 'scope did not reset');
  for (const f of ['file_quota', 'file_db1', 'file_conn']) window.testLoader.visibleFiles.add(f);
  let rejQuota, rejDb1, rejConn;
  let ranQuota = 0, ranDb1 = 0, ranConn = 0;
  window.testLoader.queueThumbnail(scopeP, 'file_quota', () => {
    ranQuota += 1;
    return new Promise((_res, rej) => { rejQuota = () => rej(Object.assign(new DOMException('Quota exceeded', 'QuotaExceededError'), { cacheStorageFailure: true, cacheConnectionFailure: false })); });
  });
  window.testLoader.queueThumbnail(scopeP, 'file_db1', () => {
    ranDb1 += 1;
    return new Promise((_res, rej) => { rejDb1 = () => rej(Object.assign(new Error('db1 error'), { cacheStorageFailure: true, cacheConnectionFailure: false, cacheStorageDb: staleDb1 })); });
  });
  window.testLoader.queueThumbnail(scopeP, 'file_conn', () => {
    ranConn += 1;
    return new Promise((_res, rej) => { rejConn = () => rej(Object.assign(new Error('conn error'), { cacheStorageFailure: true, cacheConnectionFailure: true, cacheStorageDb: staleDb1 })); });
  });
  await until(() => rejQuota && rejDb1 && rejConn, 'all 3 concurrent quota/db1/conn downloads did not enter task.download');
  assert.equal(ranQuota, 1);
  assert.equal(ranDb1, 1);
  assert.equal(ranConn, 1);
  rejQuota();
  await until(() => window.__referenceMenuFastStatus().cacheStorageFailed && window.testLoader.permanentWriteError === true);
  rejDb1();
  await until(() => !window.testLoader.tasks.has(JSON.stringify([scopeP, 'file_db1'])));
  rejConn();
  await until(() => window.testLoader.tasks.size === 0);
  assert.equal(window.testLoader.lastWriteErrorDb, null);
  assert.equal(window.testLoader.permanentWriteError, true, 'permanentWriteError must survive subsequent db1-bound and connection failures');
  window.testStorage.onReconnect();
  assert.equal(window.testLoader.permanentWriteError, true);
  assert.equal(window.__referenceMenuFastStatus().cacheStorageFailed, true, 'reconnect must NOT lift permanent quota write failure');
  window.testSession.stop();
});

test('1.0.5 미커버 경로 회귀: state.textObserver characterData·bootstrapCatalog next_cursor 불일치·쓰기 오류 uncached 릴리즈·releaseNativeImages 후발 병합', async () => {
  const item1 = { id: 'AccountUserId_u~refimage_1', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null };
  const item2 = { id: 'AccountUserId_u~refimage_2', entity_name: 'Two', entity_type: 'asset', asset_pointer: 'sediment://file_2', thumbnail_asset_pointer: null };
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const authHeaders = { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-1' };

  // 1. Per-menu state.textObserver characterData marks dirtyRows and ignores controls/icon slots;
  //    bootstrapCatalog next_cursor-only mismatch invalidates stale cached catalog and fetches page 2;
  //    ThumbnailLoader write failure releases uncached pendingRequests while keeping cached ones held;
  //    ChatGPTBridge.releaseNativeImages dedups and settles late-arriving matching() jobs (both resolve & reject).
  const dom = createDomStub();
  const observedObservers = [];
  class CapturingMutationObserver {
    constructor(cb) { this.cb = cb; this.targets = []; observedObservers.push(this); }
    observe(target, opts) { this.targets.push({ target, opts }); }
    disconnect() { this.disconnected = true; }
  }
  const db = mockDatabase();
  let holdBootstrapOnce = true, releaseBootstrapOnce = null;
  let page2Fetches = 0;
  const { window } = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-uncov',
    innerHeight: 800,
    innerWidth: 1200,
    document: { ...dom.document, querySelectorAll: s => dom.body.querySelectorAll(s) },
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    MutationObserver: CapturingMutationObserver,
    indexedDB: db,
    localStorage: stateStorage(),
    fetch: async input => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      if (url.pathname === '/backend-api/me') return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.pathname === '/backend-api/files/library/reference-images') {
        if (url.searchParams.get('cursor') === 'c2') {
          page2Fetches += 1;
          return new Response(JSON.stringify({ items: [item2], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (holdBootstrapOnce) {
          holdBootstrapOnce = false;
          await new Promise(resolve => { releaseBootstrapOnce = resolve; });
        }
        return new Response(JSON.stringify({ items: [item1], next_cursor: 'c2' }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testSession = cacheSession;',
      'window.testLoader = thumbnailLoader;',
      'window.testBridge = nativeBridge;',
      'window.testPending = pendingRequests;',
      'window.testWaitImg = (f, s, d, sc, k, p) => waitForMenuImage(f, s, d, sc, k, p);',
    ],
  });
  await until(() => db.stores.has('catalogs'), 'db upgrade failed');
  await window.fetch('https://chatgpt.com/backend-api/me', { headers: authHeaders });

  // 1a. state.textObserver characterData test.
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  const row = new dom.StubElement('div');
  row.setAttribute('role', 'menuitem');
  const labelSpan = new dom.StubElement('span', 'One');
  const textNode = { nodeType: 3, nodeValue: 'One renamed', parentElement: labelSpan };
  labelSpan.children = [textNode];
  const slot = new dom.StubElement('span');
  slot.setAttribute('data-leading-icon-slot', 'menu');
  const slotText = { nodeType: 3, nodeValue: 'icon', parentElement: slot };
  slot.children = [slotText];
  row.append(slot, labelSpan);
  menu.append(row);
  dom.document.body.append(menu);

  const state = window.testMenus.addSearch(menu);
  const textObs = observedObservers.find(o => o.targets.some(t => t.target === menu && t.opts?.characterData));
  assert.ok(textObs, 'addSearch must attach a characterData MutationObserver to menu');
  window.testMenus.scheduled = false;
  // Ignored targets: inside [data-ref-fast-controls] and [data-leading-icon-slot="menu"].
  const ctrlText = { nodeType: 3, nodeValue: 'status', parentElement: state.status };
  textObs.cb([{ target: ctrlText }, { target: slotText }]);
  assert.equal(state.dirtyRows.size, 0, 'textObserver must ignore mutations inside controls and icon slot');
  assert.equal(window.testMenus.scheduled, false);
  // Real row text mutation -> marks dirtyRows and calls schedule()!
  textObs.cb([{ target: textNode }]);
  assert.equal(state.dirtyRows.has(row), true, 'textObserver characterData inside menuitem must mark row dirty');
  assert.equal(window.testMenus.scheduled, true, 'textObserver characterData must trigger schedule()');
  state.cleanup();
  window.testMenus.mounted.delete(menu);

  // 1b. bootstrapCatalog next_cursor-only mismatch invalidates stale disk catalog (same page 0 items, next_cursor: null vs 'c2').
  window.testSession.begin();
  await until(() => releaseBootstrapOnce, 'bootstrap did not pause');
  // Seed IDB while bootstrap is awaiting page 1 with cleanReference(item1) so page-0 items match byte-for-byte
  // and ONLY next_cursor (null vs 'c2') triggers invalidation.
  const cleanedItem1 = cleanReference(item1);
  assert.equal(JSON.stringify([cleanedItem1]), JSON.stringify([item1].map(cleanReference)));
  db.stores.get('catalogs').set(scope, { key: scope, savedAt: Date.now(), identity: 'user-1', provisional: false, pages: [{ items: [cleanedItem1], next_cursor: null }] });
  releaseBootstrapOnce();
  await until(() => page2Fetches === 1 && db.stores.get('catalogs').get(scope)?.pages?.length === 2,
    'next_cursor-only mismatch in bootstrapCatalog must invalidate stale cache and collect page 2');

  // 1c. ThumbnailLoader write failure releases other uncached pendingRequests while keeping cached ones held.
  const holdMenu = new dom.StubElement('div');
  holdMenu.setAttribute('role', 'menu');
  const holdRow = new dom.StubElement('div', 'Hold');
  holdRow.setAttribute('role', 'menuitem');
  holdMenu.append(holdRow);
  dom.document.body.append(holdMenu);
  const holdState = window.testMenus.addSearch(holdMenu);
  for (const f of ['file_uncached', 'file_cached', 'file_dedup', 'file_dedup_err']) {
    holdState.rowsByFile.set(f, new Set([holdRow]));
  }
  let uncachedReleaseCalls = 0, cachedReleaseCalls = 0;
  const uncachedP = window.testWaitImg('file_uncached', undefined, null, scope, 'metadata', async () => {
    uncachedReleaseCalls += 1;
    return new Response('uncached-ok', { status: 200 });
  });
  const uncachedJob = [...window.testPending].find(j => j.file === 'file_uncached');
  uncachedJob.checking = true; // Simulate an in-flight metadata wait before write failure hits.
  const cachedP = window.testWaitImg('file_cached', undefined, null, scope, 'metadata', async () => {
    cachedReleaseCalls += 1;
    return new Response('cached-ok', { status: 200 });
  });
  cachedP.catch(() => {});
  const cachedJob = [...window.testPending].find(j => j.file === 'file_cached');
  cachedJob.checking = true;
  cachedJob.cachedKey = JSON.stringify([scope, 'file_cached']);
  window.testLoader.queueThumbnail(scope, 'file_fail_write', () => {
    throw Object.assign(new DOMException('Quota exceeded', 'QuotaExceededError'), { cacheStorageFailure: true, cacheConnectionFailure: false });
  });
  const uncachedRes = await uncachedP;
  assert.equal(await uncachedRes.text(), 'uncached-ok', 'write failure must release uncached pendingRequests');
  assert.equal(uncachedReleaseCalls, 1);
  assert.equal(cachedReleaseCalls, 0, 'write failure must NOT release already-cached pendingRequests');
  cachedJob.cancel();

  // 1d. ChatGPTBridge.releaseNativeImages late-arriving matching() dedup (resolve AND reject paths).
  let execCalls = 0, releaseExec = null;
  const dedupExec = () => {
    execCalls += 1;
    return new Promise(resolve => { releaseExec = () => resolve(new Response('shared-body', { status: 200 })); });
  };
  const jobA = window.testWaitImg('file_dedup', undefined, dedupExec, scope, 'image');
  for (const j of window.testPending) if (j.file === 'file_dedup') j.checking = true;
  window.testBridge.releaseNativeImages(scope, 'file_dedup');
  await until(() => releaseExec, 'first releaseNativeImages did not start');
  const jobB = window.testWaitImg('file_dedup', undefined, dedupExec, scope, 'image');
  for (const j of window.testPending) if (j.file === 'file_dedup') j.checking = true;
  window.testBridge.releaseNativeImages(scope, 'file_dedup'); // Deduped by selectedRequests!
  assert.equal(execCalls, 1, 'releaseNativeImages must deduplicate concurrent release calls for same scope/file');
  releaseExec();
  const [resA, resB] = await Promise.all([jobA, jobB]);
  assert.equal(await resA.text(), 'shared-body', 'initial job must receive released response');
  assert.equal(await resB.text(), 'shared-body', 'late-arriving matching() job must also receive cloned response');

  // Error path for late-arriving matching() dedup.
  let errExecCalls = 0, rejectExec = null;
  const errExec = () => {
    errExecCalls += 1;
    return new Promise((_resolve, reject) => { rejectExec = () => reject(new Error('network boom')); });
  };
  const errJobA = window.testWaitImg('file_dedup_err', undefined, errExec, scope, 'image');
  for (const j of window.testPending) if (j.file === 'file_dedup_err') j.checking = true;
  window.testBridge.releaseNativeImages(scope, 'file_dedup_err');
  await until(() => rejectExec, 'error releaseNativeImages did not start');
  const errJobB = window.testWaitImg('file_dedup_err', undefined, errExec, scope, 'image');
  for (const j of window.testPending) if (j.file === 'file_dedup_err') j.checking = true;
  window.testBridge.releaseNativeImages(scope, 'file_dedup_err');
  assert.equal(errExecCalls, 1);
  rejectExec();
  await assert.rejects(errJobA, /network boom/);
  await assert.rejects(errJobB, /network boom/);
  holdState.cleanup();
  window.testMenus.mounted.delete(holdMenu);
  window.testSession.stop();
});

test('1.0.5 버그 수정: ChatCacheSession 시작 중 토큰 회전·failedStart.auth·cacheSession.start 최신 헤더 및 startTask 미스→저장 job.cachedKey', async () => {
  // 1a. ChatCacheSession: rotation before microtask captures actual auth in failedStart; rotation mid-start triggers bounded 1-shot retry.
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const startedAuths = [];
  let releaseFirst = null;
  let failAll = false;
  const session = new ChatCacheSession({
    storage: stateStorage(),
    start: async context => {
      startedAuths.push(context.authorization);
      if (failAll) throw new Error('boom');
      if (startedAuths.length === 1) {
        await new Promise((_resolve, reject) => { releaseFirst = () => reject(new Error('stale token')); });
      }
    },
    cancel: () => {},
  });
  session.route('https://chatgpt.com/c/chat-rot');
  session.begin();
  // Rotate synchronously BEFORE microtask executes -> microtask starts with tok-2 and records tok-2 if failed.
  failAll = true;
  session.credentials({ key: 'k1', authorization: 'Bearer tok-1', headers: new Headers({ Authorization: 'Bearer tok-1' }) });
  session.credentials({ key: 'k1', authorization: 'Bearer tok-2', headers: new Headers({ Authorization: 'Bearer tok-2' }) });
  await flush();
  assert.deepEqual(startedAuths, ['Bearer tok-2'], 'microtask must start with latest rotated context');
  assert.equal(session.failedStart?.auth, 'Bearer tok-2', 'failedStart.auth must match the token actually attempted');
  assert.equal(session.running, false);
  // Repeating tok-2 must stay suppressed (not bypassed by stale tok-1 snapshot).
  session.credentials({ key: 'k1', authorization: 'Bearer tok-2', headers: new Headers({ Authorization: 'Bearer tok-2' }) });
  await flush();
  assert.deepEqual(startedAuths, ['Bearer tok-2'], 'same failed token must not retry');

  // Now test mid-start rotation: start begins with tok-3, tok-4 arrives while start awaits, tok-3 fails -> auto-retries with tok-4!
  startedAuths.length = 0;
  failAll = false;
  session.credentials({ key: 'k1', authorization: 'Bearer tok-3', headers: new Headers({ Authorization: 'Bearer tok-3' }) });
  await until(() => releaseFirst, 'first mid-start attempt did not begin');
  session.credentials({ key: 'k1', authorization: 'Bearer tok-4', headers: new Headers({ Authorization: 'Bearer tok-4' }) });
  releaseFirst();
  await flush();
  assert.deepEqual(startedAuths, ['Bearer tok-3', 'Bearer tok-4'], 'mid-start token rotation must auto-retry once with rotated token');
  assert.equal(session.running, true, 'retried session with rotated token must remain running');

  // Bounded retry: if rotated tok-5 ALSO fails without another rotation, must terminate cleanly.
  session.suspend();
  startedAuths.length = 0;
  failAll = true;
  session.credentials({ key: 'k1', authorization: 'Bearer tok-5', headers: new Headers({ Authorization: 'Bearer tok-5' }) });
  await flush();
  assert.deepEqual(startedAuths, ['Bearer tok-5']);
  assert.equal(session.running, false);

  // 1b. Runtime cacheSession.start 1-shot retry sends latest rotated requestContext.headers.
  const item1 = { id: 'AccountUserId_u~refimage_1', entity_name: 'One', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null };
  let releaseMe2;
  const rt3Auths = [];
  const db3 = mockDatabase();
  const rt3 = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-retry-hdr3',
    indexedDB: db3,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      if (url.endsWith('/backend-api/me')) {
        if (headers.get('Authorization') === 'Bearer tok-2') await new Promise(resolve => { releaseMe2 = resolve; });
        return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (new URL(url).pathname === '/backend-api/files/library/reference-images') {
        rt3Auths.push(headers.get('Authorization'));
        return new Response(JSON.stringify({ items: [item1], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
    expose: ['window.testSession = cacheSession;'],
  });
  await until(() => db3.stores.has('catalogs'), 'db3 upgrade failed');
  await rt3.window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-1', 'ChatGPT-Account-ID': 'acc-1' } });
  const slowMe = rt3.window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok-2', 'ChatGPT-Account-ID': 'acc-1' } });
  await until(() => releaseMe2, 'slow /me tok-2 not started');
  rt3.window.testSession.begin();
  await new Promise(resolve => setImmediate(resolve));
  // Now /me resolves with tok-2 while cacheSession.start's first list fetch (tok-1) was waiting on identityPromise!
  releaseMe2();
  await slowMe;
  await until(() => rt3.window.__referenceMenuFastStatus().scopeReady, '1-shot retry with rotated token did not activate scope');
  assert.deepEqual(rt3Auths, ['Bearer tok-1', 'Bearer tok-2'], 'cacheSession.start 1-shot retry must use rotated requestContext headers');
  rt3.window.testSession.stop();

  // 1c. ThumbnailLoader.startTask miss->save stamps job.cachedKey on remaining metadata/localOnly pending jobs.
  const dom = createDomStub({ hidden: true });
  const origCreate = dom.document.createElement.bind(dom.document);
  dom.document.createElement = tag => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      el.getContext = () => ({ drawImage() {} });
      el.toDataURL = () => 'data:image/webp;base64,U0FWRUQ=';
    }
    return el;
  };
  const dbMiss = mockDatabase();
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  let metaReleaseCalls = 0;
  const rtMiss = loadRuntime({
    href: 'https://chatgpt.com/c/chat-miss-save',
    document: dom.document,
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    innerHeight: 1000,
    indexedDB: dbMiss,
    Blob,
    createImageBitmap: async () => ({ width: 48, height: 48, close() {} }),
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }),
    expose: [
      'window.testSetScope = s => { setScope(s); activeTransport = { scope: s, identity: "u1", api: {} }; };',
      'window.testMenus = menuController;',
      'window.testLoader = thumbnailLoader;',
      'window.testPending = pendingRequests;',
      'window.testInventory = inventory;',
      'window.testWaitImg = (...a) => waitForMenuImage(...a);',
    ],
  });
  await until(() => dbMiss.stores.has('thumbnails'), 'dbMiss upgrade failed');
  rtMiss.window.testSetScope(scope);
  const missMenu = new dom.StubElement('div');
  const missRow = new dom.StubElement('div');
  missMenu.append(missRow);
  dom.body.append(missMenu);
  const missState = rtMiss.window.testMenus.addSearch(missMenu);
  missState.rowsByFile.set('file_1', new Set([missRow]));
  rtMiss.window.testInventory.register([item1]);
  const metaP = rtMiss.window.testWaitImg('file_1', undefined, null, scope, 'metadata', async () => {
    metaReleaseCalls += 1;
    return new Response(JSON.stringify({ download_url: 'https://example.invalid/a' }), { status: 200 });
  });
  const metaJob = [...rtMiss.window.testPending.getByFile('file_1')][0];
  metaJob.checking = true; // Already checked by pumpImages before miss->save finishes.
  const key1 = JSON.stringify([scope, 'file_1']);
  rtMiss.window.testLoader.queueThumbnail(scope, 'file_1', async () =>
    new Response(new Blob(['png'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
  await until(() => rtMiss.window.testLoader.completed.has(key1), 'miss->save task did not complete');
  assert.equal(metaJob.cachedKey, key1, 'miss->save must stamp job.cachedKey on remaining pending metadata job');

  // Later storage write failure on another file must NOT release this already-cached metadata job.
  rtMiss.window.testLoader.queueThumbnail(scope, 'file_fail', () => {
    throw Object.assign(new DOMException('Quota', 'QuotaExceededError'), { cacheStorageFailure: true, cacheConnectionFailure: false });
  });
  await until(() => rtMiss.window.__referenceMenuFastStatus().cacheStorageFailed, 'write failure not recorded');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(metaReleaseCalls, 0, 'write failure must not release miss->save cached metadata job');

  // Subsequent invalidateCorrupt without referenceSources must match job.cachedKey, reset checking=false, re-add to unchecked, and release via pumpImages!
  rtMiss.window.testLoader.sources.delete('file_1');
  rtMiss.window.testLoader.invalidateCorrupt(key1, { readOnly: false });
  assert.equal(metaJob.cachedKey, null);
  assert.equal(metaJob.checking, false);
  assert.equal(rtMiss.window.testPending.unchecked.has(metaJob), true, 'invalidateCorrupt must re-add reset job to unchecked');
  const metaRes = await metaP;
  assert.equal(metaRes.ok, true, 'pumpImages must release invalidated metadata job instead of deadlocking');
  assert.equal(metaReleaseCalls, 1);
});

test('1.0.5 성능: PreviewLoader 일괄 preloadScope·scopeKeyRange·writeCount 프룬 가드 및 레거시 마이그레이션 background=true', async () => {
  // 1. scopeKeyRange exact bounds when IDBKeyRange is defined, and undefined fallback when absent.
  assert.equal(scopeKeyRange('scope-a'), undefined, 'without global IDBKeyRange, scopeKeyRange returns undefined');
  const origIDBKeyRange = globalThis.IDBKeyRange;
  try {
    globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen, upperOpen) => ({ lower, upper, lowerOpen, upperOpen }) };
    const r = scopeKeyRange('scope-a');
    assert.deepEqual(r, { lower: '["scope-a","', upper: '["scope-a",#', lowerOpen: false, upperOpen: true });
    const kMatch = JSON.stringify(['scope-a', 'id1', 'sediment://file_1', null]);
    const kOther = JSON.stringify(['scope-b', 'id1', 'sediment://file_1', null]);
    assert.equal(kMatch >= r.lower && kMatch < r.upper, true);
    assert.equal(kOther >= r.lower && kOther < r.upper, false);
  } finally {
    if (origIDBKeyRange === undefined) delete globalThis.IDBKeyRange;
    else globalThis.IDBKeyRange = origIDBKeyRange;
  }

  // 2. Bulk preloadScope filters scope, identity, validPreview, processedPreview; warm-start runs 0 storage.get & 0 prune() on 0 writes!
  let loads = 0, getCalls = 0, pruneCalls = 0;
  const h = previewLoaderHarness({
    identity: () => 'user-1',
    load: async () => { loads += 1; return new Response('fresh', { headers: { 'Content-Type': 'image/png' } }); },
  });
  await until(() => h.database.stores.has('previews'), 'previews store not ready');
  const now = Date.now();
  const proc = `fit-${CONFIG.hoverMaxWidth}x${CONFIG.hoverMaxHeight}-medium-v1`;
  const mkRec = (name, overrides = {}) => ({
    key: h.key(name, overrides.scope || 'scope-a'),
    scope: overrides.scope || 'scope-a',
    identity: 'user-1',
    savedAt: now,
    accessedAt: now,
    blob: new Blob(['img'], { type: 'image/webp' }),
    width: 100,
    height: 100,
    processing: proc,
    ...overrides,
  });
  const store = h.database.stores.get('previews');
  store.set(h.key('p1'), mkRec('p1'));
  store.set(h.key('p2'), mkRec('p2'));
  store.set(h.key('p3'), mkRec('p3'));
  store.set(h.key('wrongId'), mkRec('wrongId', { identity: 'user-other' }));
  store.set(h.key('legacy'), mkRec('legacy', { processing: undefined, width: undefined, height: undefined }));
  store.set(h.key('otherScope', 'scope-b'), mkRec('otherScope', { scope: 'scope-b' }));

  const origGet = h.cache.storage.get.bind(h.cache.storage);
  h.cache.storage.get = (...args) => { getCalls += 1; return origGet(...args); };
  const origPrune = h.cache.prune.bind(h.cache);
  h.cache.prune = (...args) => { pruneCalls += 1; return origPrune(...args); };

  await h.loader.preloadScope('scope-a');
  assert.equal(h.loader.readyKeys.has(h.key('p1')), true);
  assert.equal(h.loader.readyKeys.has(h.key('p2')), true);
  assert.equal(h.loader.readyKeys.has(h.key('p3')), true);
  assert.equal(h.loader.readyKeys.has(h.key('wrongId')), false, 'mismatched identity must not preload');
  assert.equal(h.loader.readyKeys.has(h.key('legacy')), false, 'unprocessed legacy record must not preload');
  assert.equal(h.loader.readyKeys.has(h.key('otherScope', 'scope-b')), false, 'other scope must not preload');

  const items = ['p1', 'p2', 'p3'].map(ref);
  h.loader.registerMany('scope-a', items, h.transport);
  h.loader.finish('scope-a', items);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.loader.inventory.summary().complete, true, 'preloaded items must be immediately ready');
  assert.equal(getCalls, 0, 'warm-start preloaded previews must execute 0 individual storage.get calls');
  assert.equal(loads, 0, 'warm-start preloaded previews must execute 0 network loads');
  assert.equal(pruneCalls, 0, 'finish() with writeCount === 0 must not run prune()');

  // Legacy migration via read() passes background=true so protected keys do NOT trigger full-store pruneNow per item.
  const origPruneNow = h.cache.pruneNow.bind(h.cache);
  let pruneNowCalls = 0;
  h.cache.pruneNow = (...args) => { pruneNowCalls += 1; return origPruneNow(...args); };
  h.cache.protectedKeys.add(h.key('legacy'));
  const migrated = await h.cache.read(h.key('legacy'));
  await migrated.committed;
  assert.equal(pruneNowCalls, 0, 'legacy preview migration for protected key must pass background=true and avoid per-item pruneNow');

  // Deleting a preloaded key clears it from readyKeys via cache.onRemoved.
  h.cache.delete(h.key('p1'));
  assert.equal(h.loader.readyKeys.has(h.key('p1')), false, 'removed() must clear deleted key from readyKeys');

  // Writing a genuinely new preview increments writeCount and prunes ONCE when completed.
  const newItem = ref('brandnew');
  h.loader.registerMany('scope-a', [...items, newItem], h.transport);
  h.loader.finish('scope-a', [...items, newItem]);
  await until(() => h.loader.inventory.summary().complete, 'new preview did not finish');
  assert.equal(loads >= 1, true);
  assert.equal(pruneCalls, 1, 'exactly one prune() should run after new disk writes commit');
  assert.equal(h.loader.writeCount, 0, 'writeCount must reset to 0 after pruning');

  // 3. preloadScope settling AFTER registerMany cancels unstarted tasks and clears pendingQueue.
  h.loader.reset();
  assert.equal(h.loader.readyKeys.size, 0);
  const blocker = new DownloadQueue(1, 1);
  let releaseBlocker;
  const blockedP = blocker.run(() => new Promise(resolve => { releaseBlocker = resolve; }), undefined, () => false);
  const loader2 = new PreviewLoader({ cache: h.cache, queue: blocker, load: async () => { loads += 1; return new Response('x', { headers: { 'Content-Type': 'image/png' } }); }, scope: h.cacheOptions.scope });
  loader2.registerMany('scope-a', items, h.transport);
  assert.ok(loader2.tasks.size > 0, 'unstarted tasks queued while blocker holds background slot');
  await loader2.preloadScope('scope-a');
  assert.equal(loader2.inventory.summary().ready, 3, 'late preloadScope must mark already-registered entries ready');
  assert.equal(loader2.pendingQueue.size, 0, 'late preloadScope must drain pendingQueue');
  assert.equal(loader2.tasks.size, 0, 'late preloadScope must abort unstarted non-wanted tasks');
  releaseBlocker();
  await blockedP;
  loader2.reset();
  h.loader.reset();
  h.cache.clear();
});

test('1.0.5 성능: SharedImages.has·DownloadQueue 숫자 우선순위 티어 및 보이는 행 스크롤 0% 중복 다운로드', async () => {
  // 1. SharedImages.has() reflects in-flight, retained, expired, and failed states.
  let now = 1000;
  const shared = new SharedImages({ limit: 4, maxBytes: 1024, lifetime: 50, now: () => now });
  let releaseInflight;
  const inflightP = shared.get('k-in', () => new Promise(resolve => {
    releaseInflight = () => resolve(new Response('ok', { headers: { 'Content-Type': 'image/png' } }));
  }));
  await until(() => releaseInflight, 'shared inflight load did not start');
  assert.equal(shared.has('k-in'), true, 'in-flight key must report has() === true');
  releaseInflight();
  await inflightP;
  assert.equal(shared.has('k-in'), true, 'retained key before TTL must report has() === true');
  now += 60;
  assert.equal(shared.has('k-in'), false, 'expired key must report has() === false even before timer fires');
  shared.clear();

  // 2. DownloadQueue numeric priority tiers: 4 > 3 > 2 > 1 > 0 > -1; priority <= 0 never bypasses backgroundLimit!
  const q = new DownloadQueue(2, 1);
  const order = [];
  let relBg, relFg;
  const pBgHold = q.run(() => new Promise(resolve => { relBg = resolve; }), undefined, () => -1);
  const pFgHold = q.run(() => new Promise(resolve => { relFg = resolve; }), undefined, () => 2);
  await until(() => relBg && relFg, 'initial queue holds did not start');
  const pBgNorm = q.run(() => { order.push('bg-norm'); }, undefined, () => -1);
  const pBgShared = q.run(() => { order.push('bg-shared'); }, undefined, () => 0);
  const pVisPrev = q.run(() => { order.push('vis-prev'); }, undefined, () => 1);
  const pVisThumb = q.run(() => { order.push('vis-thumb'); }, undefined, () => 2);
  const pSharedFg = q.run(() => { order.push('shared-fg'); }, undefined, () => 3);
  const pWanted = q.run(() => { order.push('wanted'); }, undefined, () => 4);
  // Release foreground slot: all foreground tiers (4, 3, 2, 1) run in descending order; background (0, -1) MUST NOT run while pBgHold holds the 1 background slot!
  relFg();
  await Promise.all([pFgHold, pWanted, pSharedFg, pVisThumb, pVisPrev]);
  assert.deepEqual(order, ['wanted', 'shared-fg', 'vis-thumb', 'vis-prev'], 'foreground tiers must drain strictly 4 > 3 > 2 > 1');
  assert.equal(q.activeBackground, 1, 'background jobs must not bypass backgroundLimit even when foreground slot is free');
  relBg();
  await Promise.all([pBgHold, pBgShared, pBgNorm]);
  assert.deepEqual(order, ['wanted', 'shared-fg', 'vis-thumb', 'vis-prev', 'bg-shared', 'bg-norm'],
    'SharedImages-hit background (0) must run before normal background (-1)');

  // 3. Visible-scroll simulation: 12 visible uncached rows with limit=4 SharedImages -> 12 downloads (0% duplicates) & thumbnails start first!
  const scrollQueue = new DownloadQueue(4, 2);
  const scrollShared = new SharedImages({ limit: 4, lifetime: 3000 });
  const h = diskPreviewHarness();
  let networkCalls = 0;
  const startLog = [];
  const loadImage = (reference, transport, signal) => {
    const k = JSON.stringify([transport.scope, `file_${reference.id}`]);
    return scrollShared.get(k, async () => {
      networkCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 2));
      return new Response(new Blob(['imgdata'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } });
    }, signal);
  };
  const previewLoader = new PreviewLoader({
    cache: h.cache,
    queue: scrollQueue,
    load: (reference, transport, signal) => {
      startLog.push(`preview:${reference.id}`);
      return loadImage(reference, transport, signal);
    },
    scope: h.cacheOptions.scope,
    hasShared: key => scrollShared.has(key),
  });
  const items = Array.from({ length: 12 }, (_, i) => ref(`v${i}`));
  const transport = { scope: 'scope-a' };
  // Queue visible thumbnails FIRST (matching pumpImages order: pumpQueue before setVisible).
  const thumbPromises = items.map(item => {
    const k = JSON.stringify(['scope-a', `file_${item.id}`]);
    return scrollQueue.run(async () => {
      startLog.push(`thumb:${item.id}`);
      const res = await loadImage(item, transport);
      await res.blob();
    }, undefined, () => (scrollShared.has(k) ? 3 : 2));
  });
  previewLoader.setVisible(items.map(i => i.id));
  previewLoader.registerMany('scope-a', items, transport);
  previewLoader.finish('scope-a', items);
  await Promise.all(thumbPromises);
  await until(() => previewLoader.inventory.summary().complete, 'visible previews did not complete');
  assert.equal(networkCalls, 12, '12 visible rows must perform 12 unique network downloads (0% duplicate full-res fetches)');
  assert.deepEqual(startLog.slice(0, 4), ['thumb:v0', 'thumb:v1', 'thumb:v2', 'thumb:v3'], 'visible thumbnails must start ahead of hover previews');
  assert.ok(startLog.some(entry => entry.startsWith('preview:')), 'startLog must also record preview starts');

  // 4. preloadScope must NOT resurrect a preview deleted/pruned while getAll(range) was in-flight.
  const delItem = ref('del_preload');
  const delKey = JSON.stringify(['scope-a', delItem.id, delItem.asset_pointer, delItem.thumbnail_asset_pointer]);
  let releasePreloadRead;
  const origCacheReq = h.cache.storage.request.bind(h.cache.storage);
  const delRecord = { key: delKey, scope: 'scope-a', identity: 'user-a', savedAt: Date.now(), accessedAt: Date.now(), processing: 'fit-480x340-medium-v1', width: 200, height: 200, blob: new Blob(['x'], { type: 'image/webp' }) };
  h.cache.storage.request = (store, mode, action) => {
    if (store === 'previews' && mode === 'readonly') {
      return new Promise(resolve => { releasePreloadRead = () => resolve([delRecord]); });
    }
    return origCacheReq(store, mode, action);
  };
  const delLoader = new PreviewLoader({ cache: h.cache, queue: new DownloadQueue(2, 1), load: loadImage, scope: () => 'scope-a' });
  h.cache.onRemoved = keys => delLoader.removed(keys);
  delLoader.registerMany('scope-a', [delItem], { scope: 'scope-a' });
  const preloadP = delLoader.preloadScope('scope-a');
  await until(() => releasePreloadRead, 'preloadScope did not pause');
  h.cache.delete(delKey);
  releasePreloadRead();
  await preloadP;
  assert.equal(delLoader.readyKeys.has(delKey), false, 'preloadScope must not resurrect a concurrently deleted preview into readyKeys');
  assert.notEqual(delLoader.inventory.items.get(delItem.id)?.status, 'ready', 'concurrently deleted preview must not be marked ready by stale preloadScope');
  delLoader.reset();
  scrollShared.clear();
  previewLoader.reset();
  h.cache.clear();
});

test('1.0.5 성능: IndexedPendingSet·handleMenuImage 빠른 경로·rowMetaCache·syncReadOnlyRows·dirtyRows 필터', async () => {
  // 1. IndexedPendingSet preserves Set interface while indexing byFile and unchecked.
  const set = new IndexedPendingSet();
  const j1 = { file: 'f1', checking: false, settled: false };
  const j2 = { file: 'f1', checking: true, settled: false };
  const j3 = { file: 'f2', checking: false, settled: false };
  set.add(j1); set.add(j2); set.add(j3);
  assert.equal(set.size, 3);
  assert.equal(set.getByFile('f1').size, 2);
  assert.equal(set.unchecked.has(j1), true);
  assert.equal(set.unchecked.has(j2), false, 'already-checking job must not enter unchecked');
  set.delete(j1);
  assert.equal(set.getByFile('f1').size, 1);
  assert.equal(set.unchecked.has(j1), false);
  set.delete(j2);
  assert.equal(set.byFile.has('f1'), false, 'empty file bucket must be removed');
  set.clear();
  assert.equal(set.size, 0);
  assert.equal(set.byFile.size, 0);
  assert.equal(set.unchecked.size, 0);

  // 2. Runtime tests for handleMenuImage fast path, rowMetaCache, syncReadOnlyRows hoisting/readOnlySynced, and dirtyRows filter.
  const dom = createDomStub({
    hidden: true,
    selectors: sel => (sel === '[role="menu"]' ? [menu] : []),
  });
  dom.document.head = new dom.StubElement('head');
  const db = mockDatabase();
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const item1 = { id: 'AccountUserId_u~refimage_1', entity_name: 'Alpha', entity_type: 'asset', asset_pointer: 'sediment://file_1', thumbnail_asset_pointer: null };
  const item2 = { id: 'AccountUserId_u~refimage_2', entity_name: 'Beta', entity_type: 'asset', asset_pointer: 'sediment://file_2', thumbnail_asset_pointer: null };
  let observerCallback = null;
  class CapturingMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe(target) { if (target === dom.body) observerCallback = this.cb; }
    disconnect() {}
  }
  const menu = new dom.StubElement('div');
  menu.setAttribute('role', 'menu');
  let row2FiberHops = 0;
  const providerFiber = {
    memoizedProps: { cacheKey: 'ck', onRecreate: () => true, items: [] },
    return: null,
  };
  const makeRow = (id, name, countHop = false) => {
    const row = new dom.StubElement('div', name);
    row.setAttribute('role', 'menuitem');
    const fiber = { key: id };
    Object.defineProperty(fiber, 'return', {
      enumerable: true,
      get() { if (countHop) row2FiberHops += 1; return providerFiber; },
    });
    row.__reactFiber$t = fiber;
    return row;
  };
  const row1 = makeRow(item1.id, 'Alpha', false);
  const row2 = makeRow(item2.id, 'Beta', true);
  menu.append(row1, row2);
  dom.body.append(menu);

  let menuQueryCount = 0;
  const origQsa = menu.querySelectorAll.bind(menu);
  menu.querySelectorAll = sel => {
    if (sel === '[role="menuitem"]') menuQueryCount += 1;
    return origQsa(sel);
  };

  const rt = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-perf',
    document: dom.document,
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    URLSearchParams,
    innerHeight: 1000,
    indexedDB: db,
    MutationObserver: CapturingMutationObserver,
    Blob,
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.endsWith('/backend-api/me')) return new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://chatgpt.com/backend-api/files/library/reference-images')) {
        return new Response(JSON.stringify({ items: [item1, item2], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('img', { status: 200, headers: { 'Content-Type': 'image/png' } });
    },
    expose: [
      'window.testMenus = menuController;',
      'window.testSession = cacheSession;',
      'window.testPending = pendingRequests;',
      'window.testRoPending = readOnlyPending;',
      'window.testThumbMemory = thumbnailMemory;',
    ],
  });
  await until(() => db.stores.has('thumbnails'), 'db upgrade failed');
  await rt.window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'acc-1' } });
  rt.window.testMenus.updateMenus();
  const state = rt.window.testMenus.mounted.get(menu);
  assert.ok(state, 'menu did not mount');

  // 2a. rowMetaCache: repeat updateMenus performs 0 fiber parent hops on non-probe rows when rows are unchanged, and re-walks on dirtyRows.
  const hopsAfterOpen = row2FiberHops;
  assert.ok(hopsAfterOpen > 0, 'initial open walks row2 fiber');
  rt.window.testMenus.updateMenus();
  rt.window.testMenus.updateMenus();
  assert.equal(row2FiberHops, hopsAfterOpen, 'rowMetaCache must prevent repeated fiber walks on unchanged rows');
  state.dirtyRows.add(row2);
  rt.window.testMenus.updateMenus();
  assert.ok(row2FiberHops > hopsAfterOpen, 'dirtyRows must invalidate rowMetaCache for that row');

  // 2b. syncReadOnlyRows: with snapshot === null, readOnlySynced prevents rebuilding every frame, and snapshot is hoisted (1 readOnlySnapshot call per sync).
  let snapshotCalls = 0, rowRefCalls = 0;
  const origSnap = rt.window.testMenus.readOnlySnapshot.bind(rt.window.testMenus);
  const origRowRef = rt.window.testMenus.rowReference.bind(rt.window.testMenus);
  rt.window.testMenus.readOnlySnapshot = s => { snapshotCalls += 1; return origSnap(s); };
  rt.window.testMenus.rowReference = (...args) => { rowRefCalls += 1; return origRowRef(...args); };
  state.readOnlySynced = false;
  assert.equal(rt.window.testMenus.syncReadOnlyRows(state, false), true);
  assert.equal(snapshotCalls, 1, 'syncReadOnlyRows must call readOnlySnapshot once (hoisted), not once per row');
  assert.equal(state.readOnlySynced, true);
  const rowRefsAfterFirst = rowRefCalls;
  assert.ok(rowRefsAfterFirst >= 2, 'initial syncReadOnlyRows must bind rows');
  assert.equal(rt.window.testMenus.syncReadOnlyRows(state, false), false, 'second syncReadOnlyRows with unchanged snapshot must short-circuit');
  assert.equal(rowRefCalls, rowRefsAfterFirst, 'second syncReadOnlyRows must skip per-row rowReference rebuild');
  // Out-of-band syncReadOnlyRows change sets pendingAuditNeeded so next updateMenus cancels orphaned readOnlyPending jobs.
  let roCancelled = false;
  const orphanRoJob = { file: 'file_dropped_ro', cancel() { roCancelled = true; rt.window.testRoPending.delete(this); } };
  rt.window.testRoPending.add(orphanRoJob);
  rt.window.testMenus.syncReadOnlyRows(state, true);
  rt.window.testMenus.updateMenus();
  assert.equal(roCancelled, true, 'out-of-band syncReadOnlyRows must trigger orphan readOnlyPending cancellation in updateMenus');
  rt.window.testMenus.readOnlySnapshot = origSnap;
  rt.window.testMenus.rowReference = origRowRef;

  // 2c. MutationObserver dirtyRows filter: aria-selected / aria-current / data-state do NOT dirty rows; aria-label and childList DO.
  assert.ok(observerCallback, 'body MutationObserver not installed');
  state.dirtyRows.clear();
  observerCallback([
    { type: 'attributes', attributeName: 'aria-selected', target: row1 },
    { type: 'attributes', attributeName: 'aria-current', target: row1 },
    { type: 'attributes', attributeName: 'data-state', target: row2 },
  ]);
  assert.equal(state.dirtyRows.size, 0, 'hover/highlight attribute mutations must not add rows to dirtyRows');
  observerCallback([{ type: 'attributes', attributeName: 'aria-label', target: row1 }]);
  assert.equal(state.dirtyRows.has(row1), true, 'aria-label mutation must dirty row');
  state.dirtyRows.clear();
  observerCallback([{ type: 'childList', target: row2 }]);
  assert.equal(state.dirtyRows.has(row2), true, 'childList mutation must dirty row');
  state.dirtyRows.clear();

  // 2d. handleMenuImage fast path skips menusNeedSync querySelectorAll when clean and row already indexed!
  rt.window.testSession.begin();
  await until(() => rt.window.__referenceMenuFastStatus().scopeReady, 'scope did not activate');
  rt.window.testMenus.updateMenus();
  rt.window.testThumbMemory.set(JSON.stringify([scope, 'file_1']), { key: JSON.stringify([scope, 'file_1']), savedAt: Date.now(), accessedAt: Date.now(), dataUrl: 'data:image/webp;base64,MQ==', persisted: true });
  const qsaBefore = menuQueryCount;
  const ac = new AbortController();
  const heldP = rt.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_1', { signal: ac.signal });
  heldP.catch(() => {});
  await until(() => rt.window.testPending.getByFile('file_1').size === 1, 'menu image request was not held');
  assert.equal(menuQueryCount, qsaBefore, 'handleMenuImage hit on clean menu must not run querySelectorAll([role=menuitem])');
  ac.abort();
  await assert.rejects(heldP, { name: 'AbortError' });

  // When dirtyRows is non-empty, handleMenuImage MUST run updateMenus() before matching.
  state.dirtyRows.add(row2);
  const ac2 = new AbortController();
  const heldP2 = rt.window.fetch('https://chatgpt.com/backend-api/estuary/content?id=file_1', { signal: ac2.signal });
  heldP2.catch(() => {});
  await until(() => state.dirtyRows.size === 0, 'dirtyRows must force updateMenus inside handleMenuImage');
  ac2.abort();
  await assert.rejects(heldP2, { name: 'AbortError' });
  rt.window.testSession.stop();
});

test('1.0.5 성능: ComposerMentions schedulePaint 병합·Read→Write→Read→Write 배칭·오프스크린 제로 레이아웃·hostMeta 캐시', async () => {
  const dom = createDomStub({
    hidden: true,
    selectors: sel => (sel.includes('data-prompt-link-href') && sel.includes('data-list-navigation-item') ? [p1, p2, p3, placeholder, uncovered] : []),
  });
  const db = mockDatabase();
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const ops = [];
  const makePill = (id, file) => {
    const pill = new dom.StubElement('a');
    pill.setAttribute('data-prompt-link-href', `chatgpt-reference-image://${encodeURIComponent(id)}?assetPointer=sediment://${file}`);
    const origMatches = pill.matches.bind(pill);
    pill.matches = s => s.startsWith('[data-prompt-link-href^=') ? true : origMatches(s);
    const glyph = new dom.StubElement('img');
    glyph._rect = { left: 4, top: 4, right: 20, bottom: 20, width: 16, height: 16 };
    pill._rect = { left: 0, top: 0, right: 80, bottom: 24, width: 80, height: 24 };
    pill.getClientRects = () => [pill._rect];
    const origGetRect = pill.getBoundingClientRect.bind(pill);
    pill.getBoundingClientRect = () => { ops.push(`R1:${id}`); return origGetRect(); };
    const origAppend = pill.append.bind(pill);
    pill.append = (...nodes) => {
      for (const n of nodes) {
        if (n?.dataset?.refFastMentionIcon !== undefined) {
          ops.push(`W1:${id}`);
          n._rect = { left: 6, top: 4, right: 22, bottom: 20, width: 16, height: 16 };
          const origImgRect = n.getBoundingClientRect.bind(n);
          n.getBoundingClientRect = () => { ops.push(`R2:${id}`); return origImgRect(); };
        }
      }
      return origAppend(...nodes);
    };
    pill.append(glyph);
    return pill;
  };
  const p1 = makePill('AccountUserId_u~refimage_1', 'file_1');
  const p2 = makePill('AccountUserId_u~refimage_2', 'file_2');
  const p3 = makePill('AccountUserId_u~refimage_3', 'file_3');
  // Off-screen placeholder suggestion row with NO img/svg:
  const section = new dom.StubElement('div');
  section.setAttribute('data-mention-section-id', 'reference-images');
  const placeholder = new dom.StubElement('button');
  placeholder.setAttribute('data-list-navigation-item', '');
  placeholder.__reactFiber$t = { key: 'reference-image:AccountUserId_u~refimage_off', child: { memoizedProps: { assetPointer: 'sediment://file_off' } } };
  let placeholderRectCalls = 0;
  placeholder.getBoundingClientRect = () => { placeholderRectCalls += 1; return { left: 0, top: 0, width: 0, height: 0 }; };
  // Uncovered suggestion row with img but missing thumbnail -> must cache hostMeta and skip mentionIconBox/fiber DFS on repeat frames.
  let fiberWalks = 0;
  const uncovered = new dom.StubElement('button');
  uncovered.setAttribute('data-list-navigation-item', '');
  const uncGlyph = new dom.StubElement('img');
  uncovered.append(uncGlyph);
  const uncFiber = { key: 'reference-image:AccountUserId_u~refimage_unc' };
  Object.defineProperty(uncFiber, 'child', {
    enumerable: true,
    get() { fiberWalks += 1; return { memoizedProps: { assetPointer: 'sediment://file_unc' } }; },
  });
  uncovered.__reactFiber$t = uncFiber;
  let uncRectCalls = 0;
  uncovered.getBoundingClientRect = () => { uncRectCalls += 1; return { left: 0, top: 0, width: 40, height: 24 }; };

  section.append(placeholder, uncovered);
  dom.body.append(p1, p2, p3, section);

  const rt = loadRuntime({
    href: 'https://chatgpt.com/c/chat-mentions-batch',
    document: dom.document,
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    URLSearchParams,
    innerHeight: 1000,
    indexedDB: db,
    MutationObserver: class { observe() {} disconnect() {} },
    Blob,
    getComputedStyle: () => ({ position: 'static', borderRadius: '4px' }),
    window: () => ({ localStorage: stateStorage(), addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async () => new Response(JSON.stringify({ id: 'user-1' }), { headers: { 'Content-Type': 'application/json' } }),
    expose: [
      'window.testMentions = composerMentions;',
      'window.testStored = storedThumbnails;',
      'window.testRecordOwner = (u, a, o) => recordVerifiedOwner(u, a, o);',
    ],
  });
  await until(() => db.stores.has('thumbnails'), 'db upgrade failed');
  await rt.window.fetch('https://chatgpt.com/backend-api/me', { headers: { Authorization: 'Bearer tok', 'ChatGPT-Account-ID': 'acc-1' } });
  rt.window.testRecordOwner('user-1', 'acc-1', 'AccountUserId_u');
  const now = Date.now();
  for (const f of ['file_1', 'file_2', 'file_3']) {
    const k = JSON.stringify([scope, f]);
    rt.window.testStored.records.set(k, { key: k, identity: 'user-1', savedAt: now, accessedAt: now, dataUrl: 'data:image/webp;base64,T0s=' });
  }
  const loadedKeys = [];
  const origLoad = rt.window.testStored.load.bind(rt.window.testStored);
  rt.window.testStored.load = key => { loadedKeys.push(key); return origLoad(key); };

  // 1. Batched Read -> Write -> Read -> Write across p1, p2, p3.
  rt.window.testMentions.paintIcons();
  const r1Indices = ops.map((op, i) => op.startsWith('R1:') ? i : -1).filter(i => i >= 0);
  const w1Indices = ops.map((op, i) => op.startsWith('W1:') ? i : -1).filter(i => i >= 0);
  const r2Indices = ops.map((op, i) => op.startsWith('R2:') ? i : -1).filter(i => i >= 0);
  assert.equal(r1Indices.length, 3);
  assert.equal(w1Indices.length, 3);
  assert.equal(r2Indices.length, 3);
  assert.ok(Math.max(...r1Indices) < Math.min(...w1Indices), `all R1 reads must precede W1 writes: ${ops.join(',')}`);
  assert.ok(Math.max(...w1Indices) < Math.min(...r2Indices), `all W1 writes must precede R2 reads: ${ops.join(',')}`);

  // 2. Off-screen placeholder triggered 0 layout reads and 0 IDB loads.
  assert.equal(placeholderRectCalls, 0, 'off-screen placeholder without glyph must do 0 layout reads');
  assert.equal(loadedKeys.includes(JSON.stringify([scope, 'file_off'])), false, 'off-screen placeholder must not trigger IDB lookup');

  // 3. Uncovered host cached hostMeta and did 0 layout reads; repeat paintIcons does 0 extra fiber walks.
  assert.equal(uncRectCalls, 0, 'uncovered host without memory thumbnail must not measure layout');
  const walksAfterFirst = fiberWalks;
  assert.ok(walksAfterFirst > 0, 'initial uncovered host walks fiber once');
  rt.window.testMentions.paintIcons();
  rt.window.testMentions.paintIcons();
  assert.equal(fiberWalks, walksAfterFirst, 'hostMeta WeakMap must prevent repeat fiber DFS for uncovered hosts');

  // 4. schedulePaint() coalesces multiple synchronous calls into 1 paintIcons().
  let paintCalls = 0;
  const origPaint = rt.window.testMentions.paintIcons.bind(rt.window.testMentions);
  rt.window.testMentions.paintIcons = () => { paintCalls += 1; return origPaint(); };
  rt.window.testMentions.schedulePaint();
  rt.window.testMentions.schedulePaint();
  rt.window.testMentions.schedulePaint();
  assert.equal(paintCalls, 0, 'schedulePaint must be asynchronous');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(paintCalls, 1, 'schedulePaint must coalesce multiple calls into one paintIcons()');
});

test('1.0.5 리팩터링·성능: 시작 프룬 스로틀·!protectionReady 단축·scopeKeyRange 적용·teardown 통합·invalidateCorrupt·reconnect·dead code', async () => {
  // 1. Dead code removed: DownloadQueue has no .jobs getter; PersistentPreviewCache has no .backgroundWrites; centerRefreshGlyph omits .ref-fast-centered.
  assert.equal('jobs' in DownloadQueue.prototype, false, 'DownloadQueue.jobs dead getter must be removed');
  const hDead = diskPreviewHarness();
  assert.equal('backgroundWrites' in hDead.cache, false, 'PersistentPreviewCache.backgroundWrites dead field must be removed');

  // 2. PersistentPreviewCache.pruneNow() short-circuits before sorting/summing valid records when !protectionReady.
  hDead.cache.protectionReady = false;
  let sizeReads = 0;
  const now = Date.now();
  const kValid = hDead.key('v1');
  const kExpired = hDead.key('exp1');
  const expiredRec = { key: kExpired, scope: 'scope-a', savedAt: 1, accessedAt: 1, blob: new Blob(['x'], { type: 'image/webp' }) };
  const validRec = {
    key: kValid, scope: 'scope-a', savedAt: now, accessedAt: now,
    blob: Object.defineProperties(Object.create(Blob.prototype), {
      type: { value: 'image/webp' },
      size: { get() { sizeReads += 1; return 4; } },
    }),
  };
  const mockCache = new PersistentPreviewCache({
    async request(_store, _mode, action) {
      const deleted = [];
      const table = {
        getAll() {
          const req = { result: [expiredRec, validRec], onsuccess: null };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
        delete(k) { deleted.push(k); },
      };
      action(table);
      await new Promise(resolve => setImmediate(resolve));
      return deleted;
    },
  }, { scope: () => 'scope-a', diskLimit: 0, diskMaxBytes: 100, urls: { createObjectURL: () => 'b:1', revokeObjectURL() {} } });
  mockCache.protectionReady = false;
  const pruned = await mockCache.pruneNow();
  assert.deepEqual(pruned, [kExpired], '!protectionReady must still remove expired/invalid records');
  assert.equal(sizeReads, 2, '!protectionReady must only check blob.size inside validPreview (not sum valid records again)');
  mockCache.clear();
  hDead.cache.clear();

  // 3. isReconnectedStorageError unit checks.
  const dbOld = {}, dbNew = {};
  assert.equal(isReconnectedStorageError({ cacheConnectionFailure: true, cacheReconnected: true }, dbOld), true);
  assert.equal(isReconnectedStorageError({ cacheConnectionFailure: true, cacheStorageDb: dbOld }, dbNew), true);
  assert.equal(isReconnectedStorageError({ cacheConnectionFailure: true, cacheStorageDb: dbOld }, dbOld), false);
  assert.equal(isReconnectedStorageError({ cacheConnectionFailure: false, cacheReconnected: true }, dbNew), false);

  // 4. Startup prune throttle in mount() + scopeKeyRange in readScope/indexScope + teardown unification + invalidateCorrupt + onReconnect.
  const dom = createDomStub({ hidden: true });
  dom.document.head = new dom.StubElement('head');
  const ls = stateStorage();
  ls.setItem('reference-menu-fast-prune-v1', String(Date.now())); // Recent prune -> must throttle!
  const db = mockDatabase();
  const scope = JSON.stringify(['AccountUserId_u', 'acc-1']);
  const seenRanges = [];
  const origOpen = db.open.bind(db);
  db.open = (name, version) => {
    const req = origOpen(name, version);
    const conn = req.result;
    if (conn && !conn._wrapped) {
      conn._wrapped = true;
      const origTx = conn.transaction.bind(conn);
      conn.transaction = (storeName, mode) => {
        const tx = origTx(storeName, mode);
        const origStore = tx.objectStore.bind(tx);
        tx.objectStore = s => {
          const st = origStore(s);
          const origGetAll = st.getAll;
          const origGetAllKeys = st.getAllKeys;
          st.getAll = range => { if (range !== undefined) seenRanges.push([storeName, 'getAll', range]); return origGetAll(); };
          st.getAllKeys = range => { if (range !== undefined) seenRanges.push([storeName, 'getAllKeys', range]); return origGetAllKeys(); };
          return st;
        };
        return tx;
      };
    }
    return req;
  };
  let scheduledTimers = 0;
  const rt = loadRuntime({
    managed: true,
    href: 'https://chatgpt.com/c/chat-teardown',
    document: dom.document,
    NodeFilter: dom.NodeFilter,
    Element: dom.StubElement,
    URLSearchParams,
    innerHeight: 1000,
    MutationObserver: class { observe() {} disconnect() {} },
    indexedDB: db,
    Blob,
    IDBKeyRange: { bound: (lower, upper, lowerOpen, upperOpen) => ({ lower, upper, lowerOpen, upperOpen }) },
    setTimeout: (fn, ms) => { if (ms === 3000) scheduledTimers += 1; return setTimeout(fn, ms); },
    window: () => ({ localStorage: ls, addEventListener() {}, history: { pushState() {}, replaceState() {} } }),
    fetch: async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }),
    expose: [
      'window.testStorage = storage;',
      'window.testLoader = thumbnailLoader;',
      'window.testCache = thumbnailCache;',
      'window.testStored = storedThumbnails;',
      'window.testPreview = previewLoader;',
      'window.testHover = hoverPreview;',
      'window.testBridge = nativeBridge;',
      'window.testCatalog = catalogController;',
      'window.testSession = cacheSession;',
      'window.testMenus = menuController;',
      'window.testPending = pendingRequests;',
      'window.testSources = referenceSources;',
      'window.testTasks = thumbnailTasks;',
      'window.testCompleted = thumbnailCompleted;',
      'window.testFailed = thumbnailFailed;',
      'window.testSetScope = s => { setScope(s); if (s) activeTransport = { scope: s, identity: "user-1", api: {} }; };',
      'window.testClearSession = (seq, opts) => clearUserSession(seq, opts);',
      'window.testBgCatalogs = backgroundCatalogs;',
    ],
  });
  await until(() => db.stores.has('thumbnails'), 'db upgrade failed');
  assert.equal(scheduledTimers, 0, 'recent localStorage prune timestamp must skip scheduling startup prune timer');

  // 4a. scopeKeyRange passed to readScope (thumbnails.getAll), indexScope (thumbnails.getAllKeys), and preloadScope (previews.getAll).
  rt.window.testSetScope(scope);
  await rt.window.testCache.load;
  await rt.window.testStored.indexScope(scope);
  await rt.window.testPreview.preloadScope(scope);
  assert.ok(seenRanges.some(([s, m]) => s === 'thumbnails' && m === 'getAll'), 'readScope must pass scopeKeyRange to thumbnails.getAll');
  assert.ok(seenRanges.some(([s, m]) => s === 'thumbnails' && m === 'getAllKeys'), 'indexScope must pass scopeKeyRange to thumbnails.getAllKeys');
  assert.ok(seenRanges.some(([s, m]) => s === 'previews' && m === 'getAll'), 'preloadScope must pass scopeKeyRange to previews.getAll');

  // 4b. ThumbnailLoader.reset() clears collections IN-PLACE (preserving module const aliases) & finish() prunes stale tasks/storageFailed.
  const refsSources = rt.window.testSources;
  const refsTasks = rt.window.testTasks;
  const refsPending = rt.window.testPending;
  const refsCompleted = rt.window.testCompleted;
  const refsFailed = rt.window.testFailed;
  const staleAc = new AbortController();
  rt.window.testTasks.set(JSON.stringify([scope, 'file_removed']), { scope, file: 'file_removed', controller: staleAc });
  rt.window.testLoader.storageFailed.add(JSON.stringify([scope, 'file_removed']));
  rt.window.testLoader.finish(scope, [{ id: 'AccountUserId_u~refimage_keep', entity_name: 'K', asset_pointer: 'sediment://file_keep', thumbnail_asset_pointer: null }]);
  assert.equal(staleAc.signal.aborted, true, 'ThumbnailLoader.finish must abort stale in-flight tasks');
  assert.equal(rt.window.testTasks.size, 0);
  assert.equal(rt.window.testLoader.storageFailed.size, 0, 'ThumbnailLoader.finish must delete stale storageFailed entries');

  rt.window.testLoader.reset();
  assert.equal(rt.window.testLoader.sources, refsSources, 'reset() must clear sources in-place');
  assert.equal(rt.window.testLoader.tasks, refsTasks, 'reset() must clear tasks in-place');
  assert.equal(rt.window.testLoader.pending, refsPending, 'reset() must clear pending in-place');
  assert.equal(rt.window.testLoader.completed, refsCompleted, 'reset() must clear completed in-place');
  assert.equal(rt.window.testLoader.failed, refsFailed, 'reset() must clear failed in-place');

  // 4c. Read-only clearUserSession clears nativeBridge.bypassUntil = 0; active clearUserSession does NOT call hoverPreview.close() twice; cacheSession.cancel clears backgroundCatalogs.
  rt.window.testSetScope(null);
  rt.window.testBridge.bypassUntil = Date.now() + 30_000;
  rt.window.testClearSession(10, { clearIdentity: false });
  assert.equal(rt.window.testBridge.bypassUntil, 0, 'read-only clearUserSession must clear nativeBridge.bypassUntil');

  rt.window.testSetScope(scope);
  let hoverCloses = 0;
  const origClose = rt.window.testHover.close.bind(rt.window.testHover);
  rt.window.testHover.close = () => { hoverCloses += 1; return origClose(); };
  rt.window.testClearSession(20, { clearIdentity: false });
  assert.equal(hoverCloses, 1, 'active clearUserSession must close hoverPreview once (not double-clean)');
  rt.window.testHover.close = origClose;

  rt.window.testSetScope(null);
  const bgAc = new AbortController();
  rt.window.testBgCatalogs.set(scope, { controller: bgAc });
  rt.window.testSession.cancel();
  assert.equal(bgAc.signal.aborted, true);
  assert.equal(rt.window.testBgCatalogs.size, 0, 'cacheSession.cancel must clear backgroundCatalogs even when activeScope === null');

  // 4d. Active paint() onerror adds storedThumbnails.misses AND read-only paint() onerror never calls storage.delete.
  const row = new dom.StubElement('div');
  const slot = new dom.StubElement('div');
  slot.setAttribute('data-leading-icon-slot', 'menu');
  row.append(slot);
  const kActive = JSON.stringify([scope, 'file_act']);
  rt.window.testSetScope(scope);
  let storageDeletes = 0;
  const origDel = rt.window.testStorage.delete.bind(rt.window.testStorage);
  rt.window.testStorage.delete = (...a) => { storageDeletes += 1; return origDel(...a); };
  rt.window.testMenus.paint(row, { key: kActive, dataUrl: 'data:image/webp;base64,QQ==' }, { readOnly: false });
  const activeImg = slot.querySelector('[data-ref-fast-thumbnail]');
  activeImg.onerror();
  assert.equal(rt.window.testStored.misses.has(kActive), true, 'active paint() onerror must add key to storedThumbnails.misses');
  assert.equal(storageDeletes, 1, 'active paint() onerror must delete corrupt record from storage');

  const kRo = JSON.stringify([scope, 'file_ro']);
  rt.window.testMenus.paint(row, { key: kRo, dataUrl: 'data:image/webp;base64,Qg==' }, { readOnly: true });
  const roImg = slot.querySelector('[data-ref-fast-thumbnail]');
  roImg.onerror();
  assert.equal(rt.window.testStored.misses.has(kRo), true);
  assert.equal(storageDeletes, 1, 'read-only paint() onerror must NEVER call storage.delete');

  // 4e. storage.onReconnect delegates to resumeAfterReconnect(closedDbs) WITHOUT mutating previewLoader.paused.cacheConnectionFailure!
  const closedDb = {};
  rt.window.testStorage.closedDbs.add(closedDb);
  const pausedErr = Object.assign(new Error('db closing'), { cacheStorageFailure: true, cacheConnectionFailure: false, cacheStorageDb: closedDb });
  rt.window.testPreview.paused = pausedErr;
  rt.window.testStorage.onReconnect();
  assert.equal(rt.window.testPreview.paused, null, 'onReconnect must lift previewLoader pause for closedDb');
  assert.equal(pausedErr.cacheConnectionFailure, false, 'onReconnect must not mutate paused Error object in place');
  rt.window.testSession.stop();
});
