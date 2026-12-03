// Вкладка I/O: дерево модулей/групп, таблица тегов (live), диалоги подключения
// и переменной с конструкторами адресов, экспорт/импорт дерева и CSV.

let ioConns = [];            // /api/connections
let ioStatus = {};           // drivers_json по conn_id
let ioPaused = new Set();    // conn_id модулей, остановленных вручную (из /api/status)
let ioGroups = [];           // группы выбранного подключения [{group,tags}]
let ioTags = [];             // теги выбранного подключения
let ioSelConn = null;        // id выбранного подключения
let ioSelGroup = null;       // имя выбранной группы
let ioSelTagId = null;       // id выбранного тега (для «Изменить»)
let ioChecked = new Set();   // отмеченные строки (массовое удаление)

// Избранное и «изменившиеся» переменные (аналог TagTableModel.favorites/_recent
// из tag_table_model.py: окно «свежего изменения» 2.5 с). Избранное на вебе
// дополнительно переживает перезагрузку страницы через localStorage.
const IO_RECENT_WINDOW_MS = 2500;
let ioFavorites = new Set(JSON.parse(localStorage.getItem('pda_io_fav') || '[]'));
let ioRecent = new Map();     // tag_id -> время последнего изменения значения
let ioLastValues = new Map(); // tag_id -> последнее виденное значение

function ioStatusLine(text, isError = false) {
    const el = document.getElementById('io-status');
    if (!el) return;
    el.textContent = text || '';
    el.style.color = isError ? 'var(--error)' : 'var(--text-faint)';
}

// ------------------------------------------------------------------ загрузка
async function ioRefreshAll() {
    const el = document.getElementById('io-status');
    if (!el) return; // страница ещё не открыта
    try {
        ioConns = await apiGet('/api/connections');
        const st = await apiGet('/api/status');
        ioStatus = {};
        (st.drivers || []).forEach(d => { ioStatus[d.conn_id] = d; });
        ioPaused = new Set(st.manually_stopped || []);
    } catch (e) {
        ioStatusLine(`Ошибка загрузки: ${e.message}`, true);
        return;
    }
    // Сбрасываем выбор, если подключение исчезло
    if (ioSelConn == null || !ioConns.some(c => c.id === ioSelConn)) {
        ioSelConn = ioConns.length ? ioConns[0].id : null;
        ioSelGroup = null;
    }
    if (ioSelConn != null) await ioSelectConn(ioSelConn);
    else { ioGroups = []; ioTags = []; ioRenderTree(); ioRenderTags(); }
    await fetchTags(); // обновляем общее дерево сигналов/Bit
}

function ioOnTagsChanged() { /* live-обновление таблицы делает onLiveUpdate */ }

async function ioSelectConn(connId, clearGroup = false) {
    ioSelConn = connId;
    // Клик по названию модуля = «показать все переменные модуля»: сбрасываем
    // фильтр по группе. Иначе (как было) таблица оставалась отфильтрованной
    // по последней выбранной группе и на модуль «нельзя было встать».
    if (clearGroup) ioSelGroup = null;
    const conn = ioConns.find(c => c.id === connId);
    try {
        const g = await apiGet(`/api/connections/${connId}/groups`);
        ioGroups = g.groups || [];
    } catch (e) { ioGroups = []; }
    try { ioTags = await apiGet(`/api/connections/${connId}/tags`); }
    catch (e) { ioTags = []; }
    if (ioSelGroup && !ioGroups.includes(ioSelGroup)) ioSelGroup = null;
    document.getElementById('io-conn-title').textContent = conn
        ? `Переменные — ${conn.name}${ioSelGroup ? ` · ${ioSelGroup}` : ''}`
        : 'Переменные';
    ioRenderTree();
    ioRenderTags();
}

// ------------------------------------------------------------------ дерево
function ioDotClass(connId) {
    if (ioPaused.has(connId)) return 'stopped';
    const d = ioStatus[connId];
    if (!d) return '';
    const s = (d.status || '').toLowerCase();
    if (s.startsWith('error') || s.includes('failed') || s.includes('connect error') || s.includes('poll error')) return 'err';
    if (d.running && (s.startsWith('running') || s.startsWith('connected') || s.startsWith('polling') || s.startsWith('listen'))) return 'ok';
    return 'run';
}

/// Кнопка точечного стопа/старта модуля на узле дерева.
/// Для виртуальных модулей — не нужна: нет опроса оборудования.
/// Остановленный в конфигурации (enabled=false) модуль драйвером не управляет —
/// кнопки нет: его «пуск» это правка конфига, а не runtime-пауза.
function ioToggleBtn(conn) {
    if (conn.driver_type === 'virtual' || !conn.enabled) return '';
    const paused = ioPaused.has(conn.id);
    const icon = paused ? '▶' : '⏸';
    const title = paused ? 'Запустить опрос модуля' : 'Остановить опрос модуля';
    return `<button class="io-toggle" data-toggle="${conn.id}" title="${title}"
        onclick="event.stopPropagation(); ioToggleConn(${conn.id})">${icon}</button>`;
}

/// Краткая строка опроса для дерева модулей — как в Python-версии, где напротив
/// S7 и Modbus-клиента было видно фактическое время цикла. Собирается из
/// метрик драйвера (stats), а не парсится из текстового статуса.
/// Виртуальные модули не опрашивают оборудование — сводка не нужна.
function ioPollSummary(connId) {
    const c = ioConns.find(x => x.id === connId);
    if (c && c.driver_type === 'virtual') return '';
    const d = ioStatus[connId];
    const s = d && d.stats;
    if (!d || !d.running || !s || !s.cycle_ms) return '';
    let txt = `${s.cycle_ms.toFixed(1)} мс/цикл · ${Math.round(s.hz)} Гц`;
    if (s.tags) txt = `${s.tags} сигн · ${txt}`;
    if (s.requests) txt += ` · ${s.requests} запр`;
    // ПЕРЕГРУЗ: чтение дольше заданного периода — реальная частота ниже цели.
    const period = (ioConns.find(c => c.id === connId) || {}).poll_interval_ms || 0;
    if (period > 0 && s.cycle_ms > period * 1.05) txt += ' · ПЕРЕГРУЗ';
    return txt;
}

function ioRenderTree() {
    const root = document.getElementById('io-tree');
    if (!ioConns.length) { root.innerHTML = `<div class="tree-empty">Нет модулей</div>`; return; }
    let html = '';
    for (const c of ioConns) {
        const selConn = c.id === ioSelConn ? ' selected' : '';
        // Модуль — тоже цель для drop (теги уезжают в группу «Общие», как в десктопе)
        html += `<div class="io-conn${selConn}" data-conn="${c.id}" data-group="Общие"
            onclick="ioSelectConn(${c.id}, true)">
            <span class="dot ${ioDotClass(c.id)}"></span>
            <span class="io-conn-name">🔌 ${escHtml(c.name)}</span>
            <span class="io-drv">${escHtml(c.driver_type)}${c.enabled ? '' : ' · выкл'}</span>
            <span class="io-poll" data-poll="${c.id}" title="Фактическое время цикла опроса и частота (не целевой период из настроек)">${escHtml(ioPollSummary(c.id))}</span>
            ${ioToggleBtn(c)}
        </div>`;
        if (c.id !== ioSelConn) continue;
        const groups = [...new Set([...ioGroups, ...ioTags.map(t => t.group_name || 'Общие')])].sort();
        for (const g of groups) {
            const n = ioTags.filter(t => (t.group_name || 'Общие') === g).length;
            const selG = g === ioSelGroup ? ' selected' : '';
            html += `<div class="io-group${selG}" data-conn="${c.id}" data-group="${escAttr(g)}"
                onclick="ioSelectGroup('${escAttr(g)}')">📁 ${escHtml(g)} <span class="io-gcount">(${n})</span></div>`;
        }
    }
    root.innerHTML = html;
    ioBindTreeDrops(root);
}

// Drag&drop строк таблицы на узлы дерева (аналог DroppableTreeWidget):
// target=group|conn, accept-подсветка, drop -> POST /api/tags/move.
function ioBindTreeDrops(root) {
    for (const node of root.querySelectorAll('.io-conn[data-conn], .io-group[data-conn]')) {
        node.addEventListener('dragover', (e) => {
            if (!ioDragTagIds) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            node.classList.add('drop-target');
        });
        node.addEventListener('dragleave', () => node.classList.remove('drop-target'));
        node.addEventListener('drop', async (e) => {
            e.preventDefault();
            node.classList.remove('drop-target');
            const ids = ioDragTagIds;
            ioDragTagIds = null;
            if (!ids || !ids.length) return;
            const connId = Number(node.dataset.conn);
            const group = node.dataset.group || 'Общие';
            try {
                await apiPost('/api/tags/move', { ids, target_connection_id: connId, target_group: group });
                ioStatusLine(`Перенесено переменных: ${ids.length} → ${group}`);
                ioChecked.clear();
                await ioSelectConn(connId);
                await fetchTags();
            } catch (err) { ioStatusLine(`Ошибка переноса: ${err.message}`, true); }
        });
    }
}

/// Точечный стоп/старт опроса одного модуля (аналог контекстного меню
/// «Приостановить/Возобновить» в дереве десктопной версии). Пауза живёт в
/// менеджере драйверов и не меняет enabled в конфигурации.
async function ioToggleConn(connId) {
    const c = ioConns.find(x => x.id === connId);
    if (!c) return;
    const paused = ioPaused.has(connId);
    const url = `/api/connections/${connId}/${paused ? 'start' : 'stop'}`;
    ioStatusLine(paused ? `Запуск модуля «${c.name}»…` : `Остановка модуля «${c.name}»…`);
    try {
        const r = await apiPost(url, {});
        if (paused) { ioPaused.delete(connId); if (!r.ok) throw new Error('модуль выключен в конфигурации'); ioStatusLine(`Модуль «${c.name}» запущен`); }
        else { ioPaused.add(connId); ioStatusLine(`Модуль «${c.name}» остановлен (опрос)`); }
    } catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); return; }
    // Тикер статуса подтянет драйверы через секунду; здесь — мгновенная
    // перерисовка дерева, чтобы кнопка/индикатор не ждали таймера.
    ioRenderTree();
    setTimeout(ioRefreshAll, 400);
}

function ioRestartConn() {
    if (!ioSelConn) return ioStatusLine('Сначала выберите модуль', true);
    const c = ioConns.find(x => x.id === ioSelConn);
    ioStatusLine(`Перезапуск драйвера «${c.name}»…`);
    apiPost(`/api/connections/${ioSelConn}/restart`, {}).then(() => {
        ioStatusLine(`Модуль «${c.name}» перезапущен`);
        setTimeout(ioRefreshAll, 300);
    }).catch(e => ioStatusLine(`Ошибка: ${e.message}`, true));
}
function escAttr(s) { return String(s).replace(/'/g, "\\'").replace(/"/g, '&quot;'); }

function ioSelectGroup(g) {
    ioSelGroup = ioSelGroup === g ? null : g;
    ioRenderTree();
    ioRenderTags();
}

// ------------------------------------------------------------------ таблица
const IO_COLS = ['ID', 'Name', 'Группа', 'Address', 'Type', 'Scale', 'Offset', 'Unit', 'Max запись (мс)', 'Мёртвая зона', 'Value', 'Time'];
// Маппинг названия колонки → поле тега (null = не в теге, а в liveRows)
const COL_FIELD = {
    'ID': 'id', 'Name': 'name', 'Группа': 'group_name', 'Address': 'address_str',
    'Type': 'data_type', 'Scale': 'scale', 'Offset': 'offset_val', 'Unit': 'unit',
    'Max запись (мс)': 'log_interval_ms', 'Мёртвая зона': 'deadband',
    'Value': null, 'Time': null,
};
let ioSortCol = null, ioSortDir = 1;
let ioSelRows = new Set();    // выделенные строки (клик/Ctrl/Shift, как QTableView)
let ioLastRow = null;         // якорь для shift-диапазона
let ioDragTagIds = null;      // id, тащимые в данный момент на дерево
let ioVisIds = [];            // id видимых строк текущего рендера

// Избранное: сохранённый набор id (localStorage), переживает перезагрузку.
function ioSaveFavorites() {
    localStorage.setItem('pda_io_fav', JSON.stringify([...ioFavorites]));
}
function ioToggleFavorite(id) {
    if (ioFavorites.has(id)) ioFavorites.delete(id); else ioFavorites.add(id);
    ioSaveFavorites();
    ioRenderTags();
}

// Отслеживание «изменившихся» значений (TagTableModel.apply_updates):
// значение изменилось или появилось впервые -> tag в _recent на 2.5 с.
function ioTrackRecent() {
    const now = Date.now();
    for (const [id, row] of liveRows) {
        const prev = ioLastValues.get(id);
        if (row.value != null && (prev === undefined || prev !== row.value)) {
            ioLastValues.set(id, row.value);
            ioRecent.set(id, now);
        } else if (row.value != null) {
            ioLastValues.set(id, row.value);
        }
    }
    const cutoff = now - IO_RECENT_WINDOW_MS;
    for (const [id, t] of ioRecent) if (t < cutoff) ioRecent.delete(id);
}

function ioVisibleTags() {
    let tags = ioTags.slice();
    if (ioSelGroup) tags = tags.filter(t => (t.group_name || 'Общие') === ioSelGroup);
    const mode = (document.getElementById('io-filter-mode') || {}).value || 'all';
    if (mode === 'changed') tags = tags.filter(t => ioRecent.has(t.id));
    if (mode === 'fav') tags = tags.filter(t => ioFavorites.has(t.id));
    // Поиск как TagFilterModel: имя + адрес + группа + тип + единицы
    const q = (document.getElementById('io-search').value || '').trim().toLowerCase();
    if (q) tags = tags.filter(t => [t.name, t.address_str, t.group_name || '', t.data_type, t.unit || '']
        .join(' ').toLowerCase().includes(q));
    if (ioSortCol != null) {
        const fld = COL_FIELD[ioSortCol];
        tags.sort((a, b) => {
            let av, bv;
            if (fld === null) {          // 'Value' / 'Time' — из liveRows
                const la = liveRows.get(a.id), lb = liveRows.get(b.id);
                if (ioSortCol === 'Value') { av = la ? la.value : null; bv = lb ? lb.value : null; }
                else { av = la ? la.timestamp : null; bv = lb ? lb.timestamp : null; }
            } else {
                av = a[fld]; bv = b[fld];
            }
            // Числовые значения сравниваем как числа, остальные — localeCompare
            const na = Number(av), nb = Number(bv);
            if (av != null && bv != null && !isNaN(na) && !isNaN(nb) && typeof av !== 'string')
                return (na - nb) * ioSortDir;
            return String(av ?? '').localeCompare(String(bv ?? ''), undefined, { numeric: true }) * ioSortDir;
        });
    }
    return tags;
}

function ioRenderTags() {
    const table = document.getElementById('io-tag-table');
    const tags = ioVisibleTags();
    const visIds = tags.map(t => t.id);

    let html = `<thead><tr>` + IO_COLS.map(c => `<th onclick="ioSort('${c}')">${c}${ioSortCol === c ? (ioSortDir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('') + `</tr></thead><tbody>`;
    for (const t of tags) {
        const lv = liveRows.get(t.id);
        const checked = ioChecked.has(t.id) ? ' checked' : '';
        const sel = ioSelRows.has(t.id) ? ' selected' : '';
        const fav = ioFavorites.has(t.id);
        const changed = ioRecent.has(t.id);
        const valCell = lv
            ? `<span class="${lv.quality === 0 ? 'v-good' : 'v-bad'}">${fmtLiveVal(lv.value)}</span>`
            : `<span style="color:var(--text-faint)">—</span>`;
        const timeCell = lv && lv.timestamp ? formatTime(lv.timestamp) : '';
        html += `<tr class="${sel.trim()}${changed ? ' changed' : ''}${fav ? ' fav' : ''}" draggable="true"
            data-id="${t.id}" onmousedown="ioRowClick(event, ${t.id})"
            ondblclick="ioEditTag(${t.id})" oncontextmenu="ioRowMenu(event, ${t.id})"
            ondragstart="ioRowDragStart(event, ${t.id})">
            <td>${t.id}</td>
            <td><input type="checkbox"${checked} onclick="ioToggleCheck(${t.id}, this.checked); event.stopPropagation();"> ${fav ? '★ ' : ''}${escHtml(t.name)}</td>
            <td>${escHtml(t.group_name || 'Общие')}</td>
            <td>${escHtml(t.address_str)}</td>
            <td>${escHtml(t.data_type)}</td>
            <td>${t.scale}</td><td>${t.offset_val}</td><td>${escHtml(t.unit || '')}</td>
            <td>${t.log_interval_ms ?? 0}</td><td>${t.deadband ?? 0}</td>
            <td>${valCell}</td><td>${timeCell}</td></tr>`;
    }
    html += `</tbody>`;
    table.innerHTML = html;
    document.getElementById('io-tag-count').textContent = `${tags.length} из ${ioTags.length}`;
    ioVisIds = visIds;
}

// Выделение строк как в QTableView (ExtendedSelection): клик / Ctrl / Shift.
// Подсветка обновляется без перерисовки таблицы — иначе dblclick по строке
// не дожил бы до второго клика (DOM-узел был бы заменён на mousedown).
function ioRowClick(event, id) {
    if (event.target.tagName === 'INPUT') return;
    if (event.ctrlKey || event.metaKey) {
        ioSelRows.has(id) ? ioSelRows.delete(id) : ioSelRows.add(id);
    } else if (event.shiftKey && ioLastRow != null) {
        const a = ioVisIds.indexOf(ioLastRow), b = ioVisIds.indexOf(id);
        if (a >= 0 && b >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) ioSelRows.add(ioVisIds[i]);
    } else {
        ioSelRows = new Set([id]);
    }
    ioLastRow = id;
    ioSelTagId = id;
    ioApplySelection();
}

function ioApplySelection() {
    const tbody = document.querySelector('#io-tag-table tbody');
    if (!tbody) return;
    for (const tr of tbody.rows) {
        tr.classList.toggle('selected', ioSelRows.has(Number(tr.dataset.id)));
    }
}

function ioRowDragStart(event, id) {
    // Перетаскиваем все выделенные (десктоп: selectedRows)
    const ids = ioSelRows.has(id) ? [...ioSelRows] : [id];
    ioDragTagIds = ids;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', ids.join(','));
}

// Контекстное меню строки: избранное (как TagTableView.contextMenuEvent)
// + быстрые действия для выделенных переменных.
function ioRowMenu(event, id) {
    event.preventDefault();
    if (!ioSelRows.has(id)) { ioSelRows = new Set([id]); ioSelTagId = id; ioLastRow = id; ioApplySelection(); }
    ioCloseCtxMenu();
    const t = ioTags.find(x => x.id === id);
    if (!t) return;
    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    menu.id = 'io-ctx-menu';
    const fav = ioFavorites.has(id);
    const items = [
        [fav ? '★ Убрать из избранного' : '☆ В избранное', () => ioToggleFavorite(id)],
        ['⎘ Копировать (сдвиг имени/адреса)', () => ioCopyTag(id)],
        ['✏ Изменить', () => ioEditTag(id)],
        ['📊 На график', () => addSignal(id)],
    ];
    items.forEach(([label, fn]) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.onclick = () => { ioCloseCtxMenu(); fn(); };
        menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const x = Math.min(event.clientX, window.innerWidth - menu.offsetWidth - 4);
    const y = Math.min(event.clientY, window.innerHeight - menu.offsetHeight - 4);
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    setTimeout(() => document.addEventListener('mousedown', ioCloseCtxMenu, { once: true }), 0);
}

function ioCloseCtxMenu() {
    document.getElementById('io-ctx-menu')?.remove();
}

function ioSort(col) {
    if (ioSortCol === col) ioSortDir = -ioSortDir;
    else { ioSortCol = col; ioSortDir = 1; }
    ioRenderTags();
}
function ioToggleCheck(id, on) { on ? ioChecked.add(id) : ioChecked.delete(id); }
function fmtLiveVal(v) {
    if (v === null || v === undefined || isNaN(v)) return '';
    if (Math.abs(v) >= 1 && Math.abs(v - Math.round(v)) < 1e-6) return String(Math.round(v));
    return String(parseFloat(v.toFixed(3)));
}

// live-обновление только значений в таблице (без полной перерисовки DOM)
onLiveUpdate(() => {
    if (activeTab !== 'io') return;
    ioTrackRecent();
    ioRenderTags();
    ioRenderTree(); // статусы драйверов могли измениться
});

// Как prune_recent + dataChanged на таймере в io_widget.py: подсветка
// «изменившиеся» гаснет через окно 2.5 с, фильтр «changed» обновляется сам.
setInterval(() => {
    if (activeTab !== 'io') return;
    if (ioRecent.size && ioTrackRecentChanged()) ioRenderTags();
}, 500);

// Раз в секунду подтягиваем состояние драйверов и обновляем дерево НА МЕСТЕ:
// в Python-версии время цикла опроса было видно у модуля в дереве и обновлялось
// по таймеру. Перерисовывать всё дерево нельзя — слетает прокрутка и выделение,
// поэтому правим только индикатор и текст.
setInterval(async () => {
    if (activeTab !== 'io') return;
    let st;
    try { st = await apiGet('/api/status'); } catch (e) { return; }
    ioStatus = {};
    (st.drivers || []).forEach(d => { ioStatus[d.conn_id] = d; });
    ioPaused = new Set(st.manually_stopped || []);
    const root = document.getElementById('io-tree');
    if (!root) return;
    for (const node of root.querySelectorAll('.io-conn[data-conn]')) {
        const id = Number(node.dataset.conn);
        const dot = node.querySelector('.dot');
        if (dot) dot.className = `dot ${ioDotClass(id)}`;
        const poll = node.querySelector('.io-poll');
        if (poll) {
            const txt = ioPollSummary(id);
            if (poll.textContent !== txt) poll.textContent = txt;
        }
        // Кнопка ⏸/▶ тоже может устареть (например, модуль перезапустили
        // кнопкой «⟳»): правим на месте, без перерисовки всего дерева.
        const btn = node.querySelector('.io-toggle');
        if (btn) {
            const paused = ioPaused.has(id);
            const icon = paused ? '▶' : '⏸';
            if (btn.textContent !== icon) {
                btn.textContent = icon;
                btn.title = paused ? 'Запустить опрос модуля' : 'Остановить опрос модуля';
            }
        }
    }
}, 1000);

function ioTrackRecentChanged() {
    const before = ioRecent.size;
    ioTrackRecent();
    return ioRecent.size !== before;
}

// ------------------------------------------------------------------ модуль
function ioConnForm(conn, autoTsap) {
    const c = conn || {};
    const cfg = c.config || {};
    const dt = c.driver_type || 'snap7';
    const isAutoTsap = autoTsap ?? true;
    const tsapDefault = isSnap7(dt) ? (cfg.connection_type ?? (dt === 'snap7_s200' ? 3 : 1)) : '';
    const hintStyle = dt === 'snap7_s200' ? '' : 'display:none';
    return `<h3>${conn ? 'Редактирование подключения' : 'Новое подключение'}</h3>
        <div class="modal-form-row"><label>Имя модуля:</label><input id="c-name" type="text" value="${escAttr(c.name || 'New module')}"></div>
        <div class="modal-form-row"><label>Тип драйвера:</label><select id="c-driver" data-new="${isAutoTsap ? 1 : 0}" onchange="ioConnDriverChanged(this.dataset.new==='1')">${
            driverTypes.map(t => `<option value="${t.key}"${t.key === dt ? ' selected' : ''}>${escHtml(t.label)}</option>`).join('')
        }</select></div>
        <div class="modal-form-row" id="c-row-ip"><label>IP-адрес контроллера:</label><input id="c-ip" type="text" value="${escAttr(cfg.ip || '192.168.0.1')}"></div>
        <div class="modal-form-row" id="c-row-port"><label>TCP Порт:</label><input id="c-port" type="number" value="${cfg.port ?? 102}"></div>
        <div class="modal-form-row" id="c-row-rack"><label>Стойка (Rack):</label><input id="c-rack" type="number" min="0" max="15" value="${cfg.rack ?? 0}"></div>
        <div class="modal-form-row" id="c-row-slot"><label>Слот ЦПУ (Slot):</label><input id="c-slot" type="number" min="0" max="15" value="${cfg.slot ?? 1}"></div>
        <div class="modal-form-row" id="c-row-tsap"><label>Connection type (TSAP):</label><select id="c-tsap">${
            [1,2,3,4,5,6,7].map(n => `<option value="${n}"${n === tsapDefault ? ' selected' : ''}>${n} — ${tsapLabel(n)}</option>`).join('')
        }</select><div id="c-tsap-hint" style="font-size:12px;color:var(--warn);margin-top:4px;${hintStyle}">Для LOGO! 8 (6ED1052-...-0BA2) ставьте <b>3 — Basic</b>. В LOGO!Soft Comfort: Tools → Ethernet Connections → Server Connection, Local TSAP = 0x0300.</div></div>
        <div class="modal-form-row" id="c-row-slave"><label>Slave ID:</label><input id="c-slave" type="number" min="1" max="255" value="${cfg.slave_id ?? 1}"></div>
        <div class="modal-form-row" id="c-row-protocol"><label>Протокол:</label><select id="c-protocol"><option value="tcp"${(cfg.protocol || 'tcp') === 'tcp' ? ' selected' : ''}>Modbus TCP (MBAP)</option><option value="rtu_over_tcp"${cfg.protocol === 'rtu_over_tcp' ? ' selected' : ''}>Modbus RTU over TCP</option></select></div>
        <div class="modal-form-row" id="c-row-poll"><label>Период опроса (мс):</label><input id="c-poll" type="number" min="1" max="60000" step="5" value="${c.poll_interval_ms ?? 100}"></div>
        <div class="modal-form-row" id="c-row-enabled"><label>Включено:</label><input id="c-enabled" type="checkbox"${conn ? (c.enabled ? ' checked' : '') : ' checked'} style="flex:0"></div>
        <div class="modal-btns">
            <button class="btn-del" onclick="closeModal()">Отмена</button>
            <button class="btn-action" onclick="ioConnSave(${conn ? conn.id : 0})">Сохранить</button>
        </div>`;
}

// Подписи типов TSAP: 1=PG, 2=HMI, 3=Basic, 4=NST, 5=OP, 6=Other, 7=Third-party
function tsapLabel(n) {
    const labels = {
        1: 'PG (S7-300/400/1200/1500)',
        2: 'HMI (операторский панель)',
        3: 'Basic (S7-200 SMART / LOGO! 8)',
        4: 'NST (Network Slave)',
        5: 'OP (операторская станция)',
        6: 'Other',
        7: 'Third-party',
    };
    return labels[n] || '';
}

function isSnap7(key) { return key === 'snap7' || key === 'snap7_s200'; }
function ioConnDriverChanged(isNew) {
    const dt = document.getElementById('c-driver').value;
    const isS7 = isSnap7(dt);
    // Виртуальный модуль — выражения, сетевые и runtime-параметры ему не нужны.
    const isVirt = dt === 'virtual';
    document.getElementById('c-row-ip').style.display = isVirt ? 'none' : '';
    document.getElementById('c-row-port').style.display = isVirt ? 'none' : '';
    document.getElementById('c-row-rack').style.display = isS7 ? '' : 'none';
    document.getElementById('c-row-slot').style.display = isS7 ? '' : 'none';
    document.getElementById('c-row-tsap').style.display = isS7 ? '' : 'none';
    document.getElementById('c-row-slave').style.display = dt === 'modbus_client' ? '' : 'none';
    document.getElementById('c-row-protocol').style.display = dt === 'modbus_client' ? '' : 'none';
    document.getElementById('c-row-poll').style.display = isVirt ? 'none' : '';
    document.getElementById('c-row-enabled').style.display = isVirt ? 'none' : '';
    if (!isVirt) document.getElementById('c-port').value = isS7 ? 102 : 502;
    // Автоподстановка TSAP только для новых подключений
    if (isNew && isS7) {
        const tsap = document.getElementById('c-tsap');
        tsap.value = dt === 'snap7_s200' ? 3 : 1;
    }
    // Показать/скрыть подсказку для LOGO/S200
    const hint = document.getElementById('c-tsap-hint');
    if (hint) hint.style.display = dt === 'snap7_s200' ? '' : 'none';
}

function ioAddConn() { openModal(ioConnForm(null, true), () => ioConnDriverChanged(true)); }
function ioEditConn() {
    const c = ioConns.find(x => x.id === ioSelConn);
    if (!c) return ioStatusLine('Сначала выберите модуль', true);
    openModal(ioConnForm(c, false), () => ioConnDriverChanged(false));
}

async function ioConnSave(id) {
    const dt = document.getElementById('c-driver').value;
    const config = { ip: document.getElementById('c-ip').value.trim(), port: Number(document.getElementById('c-port').value) };
    if (isSnap7(dt)) {
        config.rack = Number(document.getElementById('c-rack').value);
        config.slot = Number(document.getElementById('c-slot').value);
        config.connection_type = Number(document.getElementById('c-tsap').value);
    }
    else if (dt === 'modbus_client') {
        config.slave_id = Number(document.getElementById('c-slave').value);
        config.protocol = document.getElementById('c-protocol').value;
    }
    const body = {
        name: document.getElementById('c-name').value.trim() || 'Connection',
        driver_type: dt,
        enabled: dt === 'virtual' ? true : document.getElementById('c-enabled').checked,
        poll_interval_ms: dt === 'virtual' ? 500 : Number(document.getElementById('c-poll').value),
        config,
    };
    try {
        if (id) await apiPut(`/api/connections/${id}`, body);
        else await apiPost('/api/connections', body);
        closeModal();
        ioStatusLine('Модуль сохранён, стек перезапущен');
        await ioRefreshAll();
    } catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); }
}

async function ioDelConn() {
    if (!ioSelConn) return ioStatusLine('Сначала выберите модуль', true);
    const c = ioConns.find(x => x.id === ioSelConn);
    if (await confirmBox(`Удалить модуль «${c.name}» со всеми сигналами?`) !== true) return;
    try { await apiDel(`/api/connections/${ioSelConn}`); ioSelGroup = null; await ioRefreshAll(); }
    catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); }
}

// ------------------------------------------------------------------ группы
function ioAddGroup() {
    if (!ioSelConn) return ioStatusLine('Сначала выберите модуль', true);
    openModal(`<h3>Новая группа</h3>
        <div class="modal-form-row"><label>Название группы:</label><input id="g-name" type="text" value=""></div>
        <div class="modal-btns"><button class="btn-del" onclick="closeModal()">Отмена</button>
        <button class="btn-action" onclick="ioGroupSave()">Создать</button></div>`);
}
async function ioGroupSave() {
    const name = document.getElementById('g-name').value.trim();
    if (!name) return;
    try { await apiPost(`/api/connections/${ioSelConn}/groups`, { name }); closeModal(); await ioSelectConn(ioSelConn); }
    catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); }
}
function ioRenameGroup() {
    if (!ioSelGroup) return ioStatusLine('Выберите группу в дереве', true);
    openModal(`<h3>Переименовать группу</h3>
        <div class="modal-form-row"><label>Новое название:</label><input id="g-new" type="text" value="${escAttr(ioSelGroup)}"></div>
        <div class="modal-btns"><button class="btn-del" onclick="closeModal()">Отмена</button>
        <button class="btn-action" onclick="ioGroupRename()">Применить</button></div>`);
}
async function ioGroupRename() {
    const name = document.getElementById('g-new').value.trim();
    if (!name) return;
    try { await apiPost(`/api/connections/${ioSelConn}/groups/rename`, { old: ioSelGroup, new: name }); closeModal(); ioSelGroup = name; await ioSelectConn(ioSelConn); }
    catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); }
}
async function ioDelGroup() {
    if (!ioSelGroup) return ioStatusLine('Выберите группу в дереве', true);
    const withTags = await confirmBox(`Удалить группу «${ioSelGroup}» вместе с сигналами?`, { yes: 'С сигналами', no: 'Только группу', cancel: 'Отмена' });
    if (withTags === null) return;
    try { await apiPost(`/api/connections/${ioSelConn}/groups/delete`, { name: ioSelGroup, with_tags: withTags === true }); ioSelGroup = null; await ioSelectConn(ioSelConn); await fetchTags(); }
    catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); }
}

// ------------------------------------------------------------------ переменная
function driverInfo(key) { return driverTypes.find(t => t.key === key) || {}; }

const BASE_TYPES = ['FLOAT', 'INT16', 'UINT16', 'BOOL'];
const S7_EXTRA = ['BYTE', 'DWORD', 'DINT'];
const MODBUS_TYPES = ['INT16', 'UINT16', 'FLOAT', 'BOOL'];
const SIZE_TYPES = { B: ['BYTE'], W: ['INT16', 'UINT16'], D: ['FLOAT', 'DWORD', 'DINT'], X: ['BOOL'] };
const SIZE_BY_TYPE = { BOOL: 'X', BYTE: 'B', FLOAT: 'D', INT16: 'W', UINT16: 'W', DWORD: 'D', DINT: 'D' };

// Парсеры адреса (обратный разбор для конструктора).
/// Размер для конструктора: буква в адресе важнее всего, но каноническая
/// запись бита Siemens («M100.2», «V100.3», «DB1.DBX0.1» без буквы X у M/I/Q/V)
/// буквы не содержит — и это именно бит, а не байт. Без этого конструктор
/// показывал «Размер: B», список типов сжимался до BYTE (BOOL не подставлялся),
/// строка «Бит» скрывалась, а любое изменение в конструкторе пересобирало
/// адрес в MB100 и молча теряло бит.
function s7Size(letter, bit) {
    if (letter) return letter.toUpperCase();
    return (bit === undefined || bit === null) ? 'B' : 'X';
}

function parseS7(address, s200) {
    let m = /^DB(\d+)\.DB([BWDX])(\d+)(?:\.(\d+))?$/i.exec(address.trim());
    if (m) return { area: 'DB', db: +m[1], size: m[2].toUpperCase(), offset: +m[3], bit: +(m[4] ?? 0) };
    // V100.3 / V-память SMART
    m = /^V([BWDX])?(\d+)(?:\.(\d+))?$/i.exec(address.trim());
    if (m && s200) return { area: 'V', db: 1, size: s7Size(m[1], m[3]), offset: +m[2], bit: +(m[3] ?? 0) };
    m = /^([MIQ])([BWDX]?)(\d+)(?:\.(\d+))?$/i.exec(address.trim());
    if (m) return { area: m[1].toUpperCase(), db: 1, size: s7Size(m[2], m[4]), offset: +m[3], bit: +(m[4] ?? 0) };
    return null;
}

function buildS7(p) {
    if (p.area === 'DB') return `DB${p.db}.DB${p.size}${p.offset}` + (p.size === 'X' ? `.${p.bit}` : '');
    if (p.size === 'X') return `${p.area}${p.offset}.${p.bit}`;   // M3.4, I0.1, V100.3
    return `${p.area}${p.size}${p.offset}`;
}
function parseModbus(address) {
    const a = address.trim().toUpperCase();
    let m = /^(HR|IR|C|DI)(\d+)$/.exec(a);
    if (m) return { area: m[1], offset: +m[2] };
    if (/^\d+$/.test(a)) return { area: 'HR', offset: +a };
    return null;
}
function buildModbus(p) { return p.area === 'HR' ? String(p.offset) : `${p.area}${p.offset}`; }

function ioTagForm(tag, conn) {
    const t = tag || {};
    const dtKey = conn.driver_type;
    const info = driverInfo(dtKey);
    const addr = info.address || {};
    const areas = addr.areas || [];
    const isS7 = isSnap7(dtKey), isMb = (dtKey === 'modbus_client' || dtKey === 'modbus_server');
    const isVirt = dtKey === 'virtual';
    let types = BASE_TYPES.concat(isS7 ? S7_EXTRA : []);
    if (isMb) types = MODBUS_TYPES;
    if (t.data_type && !types.includes(t.data_type)) types.unshift(t.data_type);
    const curType = t.data_type || types[0];

    const groups = [...new Set([...ioGroups, ...ioTags.map(x => x.group_name || 'Общие'), 'Общие'])].sort();

    let html = `<h3>${tag ? 'Редактирование переменной' : 'Создать переменную'}</h3>
        <div class="modal-form-row"><label>Имя (Name):</label><input id="t-name" type="text" value="${escAttr(t.name || 'New_Signal')}"></div>
        <div class="modal-form-row"><label>Группа:</label><select id="t-group">${groups.map(g => `<option${g === (t.group_name || 'Общие') ? ' selected' : ''}>${escHtml(g)}</option>`).join('')}</select></div>
        <div class="modal-form-row"><label>${isVirt ? 'Выражение:' : 'Адрес:'}</label><input id="t-addr" type="text" value="${escAttr(isVirt ? (t.address_str ?? '') : (t.address_str ?? '0'))}" oninput="ioTagAddrChanged()" placeholder="${escAttr(addr.hint || '')}"></div>`;

    if (isVirt) {
        // Помощник выражения: список всех сигналов приложения, клик вставляет [id].
        const ex = addr.examples || [];
        html += `<div class="modal-addr-box"><div class="addr-title">🧮 Сигналы для выражения (клик вставляет [id])</div>
            <div class="modal-form-row"><label>Поиск:</label><input id="v-search" type="text" placeholder="имя сигнала или модуля…" oninput="ioVirtRender()" style="width:100%"></div>
            <div id="v-list" style="max-height:160px;overflow:auto;font-size:12px"></div>
        </div>
        <div class="modal-addr-box"><div class="addr-title">📋 Примеры выражений (клик подставляет)</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;padding:2px 0">
            ${ex.map(e => `<button class="btn-action" style="font-size:12px;padding:2px 8px" title="${escAttr(e[2] || '')}" onclick="ioVirtExample('${escAttr(e[0])}')">${escHtml(e[0])}</button>`).join('')}
            </div>
        </div>`;
    } else if (isS7) {
        const p = parseS7(t.address_str ?? 'MW0', dtKey === 'snap7_s200') || { area: areas[0]?.[0] || 'M', db: 1, size: 'W', offset: 0, bit: 0 };
        html += `<div class="modal-addr-box"><div class="addr-title">🧩 Конструктор S7</div>
            <div class="modal-form-row"><label>Область:</label><select id="s-area" onchange="ioS7Changed()">${areas.map(a => `<option value="${a[0]}"${a[0] === p.area ? ' selected' : ''}>${escHtml(a[1])}</option>`).join('')}</select></div>
            <div class="modal-form-row" id="s-row-db"><label>Номер DB:</label><input id="s-db" type="number" min="1" max="9999" value="${p.db}" oninput="ioS7Changed()"></div>
            <div class="modal-form-row"><label>Размер:</label><select id="s-size" onchange="ioS7Changed()">${['B','W','D','X'].map(s => `<option value="${s}"${s === p.size ? ' selected' : ''}>${s}</option>`).join('')}</select></div>
            <div class="modal-form-row"><label>Смещение:</label><input id="s-off" type="number" min="0" max="65535" value="${p.offset}" oninput="ioS7Changed()"></div>
            <div class="modal-form-row" id="s-row-bit"><label>Бит:</label><select id="s-bit" onchange="ioS7Changed()">${[0,1,2,3,4,5,6,7].map(b => `<option${b === p.bit ? ' selected' : ''}>${b}</option>`).join('')}</select></div>
        </div>`;
    } else if (isMb) {
        const p = parseModbus(t.address_str ?? '0') || { area: 'HR', offset: 0 };
        html += `<div class="modal-addr-box"><div class="addr-title">🧩 Конструктор Modbus</div>
            <div class="modal-form-row"><label>Область:</label><select id="m-area" onchange="ioMbChanged()">${areas.map(a => `<option value="${a[0]}"${a[0] === p.area ? ' selected' : ''}>${escHtml(a[1])}</option>`).join('')}</select></div>
            <div class="modal-form-row"><label>Номер:</label><input id="m-off" type="number" min="0" max="65535" value="${p.offset}" oninput="ioMbChanged()"></div>
        </div>`;
    }

    html += `<div id="t-hint" class="modal-hint"></div>
        <div class="modal-form-row"><label>Тип данных:</label><select id="t-type" onchange="ioTagTypeChanged()">${types.map(x => `<option${x === curType ? ' selected' : ''}>${x}</option>`).join('')}</select></div>
        <div class="modal-form-row"><label>Масштаб (Scale):</label><input id="t-scale" type="number" step="0.0001" value="${t.scale ?? 1.0}"></div>
        <div class="modal-form-row"><label>Смещение (Offset):</label><input id="t-offset" type="number" step="0.01" value="${t.offset_val ?? 0.0}"></div>
        <div class="modal-form-row"><label>Ед. изм.:</label><input id="t-unit" type="text" value="${escAttr(t.unit || '')}"></div>
        <div class="modal-form-row"><label title="Максимальный период записи в архив. Любое изменение значения пишется сразу (в пределах цикла журнала); это поле лишь задаёт верхнюю границу «молчания»: если сигнал не меняется, точка ставится принудительно не реже чем раз в N мс. 0 — писать только изменения (COV): стоячий сигнал в архиве не появится вовсе. На период опроса модуля не влияет — он читает ПЛК по своей частоте всегда.">Max период записи (мс):</label><input id="t-log" type="number" min="0" step="50" value="${t.log_interval_ms ?? 0}"></div>
        <div class="modal-form-row"><label>Мёртвая зона:</label><input id="t-dead" type="number" step="0.001" value="${t.deadband ?? 0.0}"></div>
        <div class="modal-btns"><button class="btn-del" onclick="closeModal()">Отмена</button>
        <button class="btn-action" onclick="ioTagSave(${tag ? tag.id : 0}, ${conn.id})">Сохранить</button></div>`;
    return html;
}

function ioTagOpen(tag) {
    const conn = ioConns.find(c => c.id === ioSelConn);
    if (!conn) return ioStatusLine('Сначала выберите модуль', true);
    // ioTagAddrChanged, а не ioTagAddrValidate: он разбирает адрес, заполняет
    // конструктор и ОБРЕЗАЕТ список типов под размер адреса. Иначе у сигнала
    // M100.2 с исторически сохранённым BYTE форма показала бы BYTE, хотя бит
    // может быть только BOOL (сервер при опросе BOOL и так подставляет).
    openModal(ioTagForm(tag, conn), () => { ioTagAddrChanged(); ioS7Gating(); ioVirtRender(); });

}

function ioAddTag() { ioTagOpen(null); }
function ioEditTag(id) {
    if (id == null) id = ioSelTagId;
    const t = ioTags.find(x => x.id === (id != null ? id : ioSelTagId));
    if (!t) return ioStatusLine('Выберите переменную', true);
    ioSelTagId = t.id;
    ioTagOpen(t);
}

function ioS7Gating() {
    const area = document.getElementById('s-area'); if (!area) return;
    document.getElementById('s-row-db').style.display = area.value === 'DB' ? '' : 'none';
    document.getElementById('s-row-bit').style.display = document.getElementById('s-size').value === 'X' ? '' : 'none';
}
function ioS7Changed() {
    const p = { area: document.getElementById('s-area').value, db: Number(document.getElementById('s-db').value) || 1,
        size: document.getElementById('s-size').value, offset: Number(document.getElementById('s-off').value),
        bit: Number(document.getElementById('s-bit').value) };
    document.getElementById('t-addr').value = buildS7(p);
    const allow = SIZE_TYPES[p.size];
    if (allow) ioRestrictTypes(allow);
    ioS7Gating();
    ioTagAddrValidate();
}
function ioMbChanged() {
    const p = { area: document.getElementById('m-area').value, offset: Number(document.getElementById('m-off').value) };
    document.getElementById('t-addr').value = buildModbus(p);
    ioTagAddrValidate();
}

// -------------------------------------------------------- помощник выражений
// ioVirtRender — список сигналов для вставки [id]; клик добавляет ссылку в поле.
function ioVirtRender() {
    const box = document.getElementById('v-list');
    if (!box) return;
    const q = ((document.getElementById('v-search') || {}).value || '').toLowerCase();
    const editingId = (ioTags.find(x => x.id === ioSelTagId) || {}).id;
    const rows = (typeof allTags !== 'undefined' ? allTags : [])
        .filter(t => t.id !== editingId)
        .filter(t => !q || ((t.name || '') + ' ' + (t.connection || '')).toLowerCase().includes(q))
        .slice(0, 300);
    box.innerHTML = rows.map(t =>
        `<div style="padding:2px 6px;cursor:pointer" title="Вставить [${t.id}]" onclick="ioVirtInsert(${t.id})">` +
        `<b>[${t.id}]</b> ${escHtml(t.name || '')} <span style="opacity:.55">${escHtml(t.connection || '')}</span></div>`
    ).join('') || '<div style="padding:4px 6px;opacity:.6">нет совпадений</div>';
}
function ioVirtInsert(id) {
    const el = document.getElementById('t-addr');
    if (!el) return;
    const s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? el.value.length;
    const ref = `[${id}]`;
    el.value = el.value.slice(0, s) + ref + el.value.slice(e);
    el.focus();
    el.selectionStart = el.selectionEnd = s + ref.length;
    ioTagAddrValidate();
}
// Кнопка «Примеры выражений»: подставляет шаблон целиком, выделяя [id]
// для быстрой замены через список сигналов выше.
function ioVirtExample(expr) {
    const el = document.getElementById('t-addr');
    if (!el) return;
    el.value = expr;
    el.focus();
    const m = /\[\d+\]/.exec(expr);
    if (m) { el.selectionStart = m.index; el.selectionEnd = m.index + m[0].length; }
    ioTagAddrValidate();
}
function ioTagAddrChanged() {
    // Ручной ввод -> обратно в конструктор, не пересобирая поле адреса
    const dtKey = (ioConns.find(c => c.id === ioSelConn) || {}).driver_type;
    const a = document.getElementById('t-addr').value;
    if (isSnap7(dtKey)) {
        const p = parseS7(a, dtKey === 'snap7_s200');
        if (p) {
            ioSetSelect('s-area', p.area); ioSetVal('s-db', p.db); ioSetSelect('s-size', p.size);
            ioSetVal('s-off', p.offset); ioSetSelect('s-bit', String(p.bit));
            const allow = SIZE_TYPES[p.size]; if (allow) ioRestrictTypes(allow);
            ioS7Gating();
        }
    } else if (dtKey === 'modbus_client' || dtKey === 'modbus_server') {
        const p = parseModbus(a); if (p) { ioSetSelect('m-area', p.area); ioSetVal('m-off', p.offset); }
    }
    ioTagAddrValidate();
}
function ioSetSelect(id, v) { const el = document.getElementById(id); if (el) [...el.options].forEach(o => o.selected = o.value === v); }
function ioSetVal(id, v) { const el = document.getElementById(id); if (el) el.value = v; }
function ioRestrictTypes(allow) {
    const sel = document.getElementById('t-type'); if (!sel) return;
    const keep = sel.value;
    const cur = [...sel.options].map(o => o.value);
    if (cur.join() !== allow.join()) {
        sel.innerHTML = allow.map(x => `<option>${x}</option>`).join('');
    }
    if (allow.includes(keep)) sel.value = keep;
}
function ioTagTypeChanged() {
    const dtKey = (ioConns.find(c => c.id === ioSelConn) || {}).driver_type;
    if (isSnap7(dtKey)) {
        const want = SIZE_BY_TYPE[document.getElementById('t-type').value];
        if (want && document.getElementById('s-size')) { ioSetSelect('s-size', want); ioS7Changed(); return; }
    }
    ioTagAddrValidate();
}

async function ioTagAddrValidate() {
    const hint = document.getElementById('t-hint'); if (!hint) return;
    const conn = ioConns.find(c => c.id === ioSelConn) || {};
    const address = document.getElementById('t-addr').value.trim();
    const dataType = document.getElementById('t-type').value;
    try {
        const r = await apiPost('/api/validate/address', { driver_type: conn.driver_type, address, data_type: dataType });
        hint.className = 'modal-hint ' + (r.ok ? 'ok' : 'error');
        hint.textContent = r.ok ? '✓ Адрес разобран корректно' : ('⚠ ' + (r.error || 'некорректный адрес'));
        ioHint._ok = r.ok;
    } catch (e) { ioHint._ok = undefined; }
}
const ioHint = {};

async function ioTagSave(id, connId) {
    if (ioHint._ok === false) { ioStatusLine('Адрес некорректен — сохранение отменено', true); return; }
    const body = {
        id, connection_id: connId,
        name: document.getElementById('t-name').value.trim() || 'Unnamed',
        address_str: document.getElementById('t-addr').value.trim() || '0',
        data_type: document.getElementById('t-type').value,
        scale: Number(document.getElementById('t-scale').value),
        offset_val: Number(document.getElementById('t-offset').value),
        unit: document.getElementById('t-unit').value.trim(),
        group_name: document.getElementById('t-group').value.trim() || 'Общие',
        log_interval_ms: Number(document.getElementById('t-log').value),
        deadband: Number(document.getElementById('t-dead').value),
    };
    try {
        if (id) await apiPut(`/api/tags/${id}`, body);
        else await apiPost('/api/tags', body);
        closeModal();
        await ioSelectConn(connId); await fetchTags();
    } catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); }
}

async function ioDelTags() {
    const ids = [...ioChecked];
    if (!ids.length && ioSelTagId != null) ids.push(ioSelTagId);
    if (!ids.length) return ioStatusLine('Отметьте переменные для удаления', true);
    if (await confirmBox(`Удалить ${ids.length} переменн. (сигналы)?`) !== true) return;
    try { await apiPost('/api/tags/delete', { ids }); ioChecked.clear(); ioSelTagId = null; await ioSelectConn(ioSelConn); await fetchTags(); }
    catch (e) { ioStatusLine(`Ошибка: ${e.message}`, true); }
}

// ------------------------------------------------------------------ копирование переменной
// Порт _next_name / _next_address / _copy_last_tag из io_widget.py.

// 'DB3.DBW0' -> 'DB3.DBW01', 'Feed2' -> 'Feed3'; следующий свободный хвост.
function ioNextName(base, taken) {
    const m = /(\d+)$/.exec(base || '');
    const stem = m ? base.slice(0, m.index) : (base || '');
    let nxt = m ? parseInt(m[1], 10) + 1 : 1;
    let name = `${stem}${nxt}`;
    while (taken.has(name)) { nxt += 1; name = `${stem}${nxt}`; }
    return name;
}

// Следующий элемент того же типа: Modbus — целочисленный регистр (+1,
// у FLOAT две ячейки); S7 — смещение на размер чтения (DB1.DBW4 -> DB1.DBW6,
// VW100 -> VW102, бит -> следующий).
function ioNextAddress(address, dataType) {
    const addr = (address || '').trim();
    const up = dataType.toUpperCase();

    // Modbus с областью: C7 -> C8, DI15 -> DI16, HR100(FLOAT) -> HR102.
    const mb = parseModbus(addr);
    const isNumeric = !!addr.replace(/^-/, '').match(/^\d+$/);
    if (mb && (!isNumeric || mb.area !== 'HR')) {
        const isBit = ['C', 'DI'].includes(mb.area);
        const step = isBit ? 1 : (up === 'FLOAT' ? 2 : 1);
        // Явный префикс сохраняем; канонический числовой HR — остаётся числом.
        const explicit = /^[a-z]/i.test(addr) || addr.toLowerCase().includes('x');
        if (mb.area === 'HR' && !explicit) return String(mb.offset + step);
        return `${mb.area}${mb.offset + step}`;
    }

    if (addr.replace(/^-/, '').match(/^\d+$/)) {
        const step = up === 'FLOAT' ? 2 : 1;
        return String(parseInt(addr, 10) + step);
    }

    // S7: DB1.DBW4 / DB1.DBX0.0 / MW230 / VW100 / V100.3 / M3.4 / SM0.0
    const norm = addr.toUpperCase().replace(/%/g, '').replace(/ /g, '');
    const m = /^(?:DB(\d+)\.DB([WBXD])(\d+)|([MVIEQ]|SM)([WBXD]?)(\d+))(?:\.(\d+))?$/.exec(norm);
    if (!m) return addr;
    const bitRaw = m[7];
    let bit = parseInt(bitRaw || '0', 10);
    let sizeLetter = m[2] || m[5] || ({ FLOAT: 'D', DWORD: 'D', DINT: 'D', BOOL: 'X', BYTE: 'B' }[up] || 'W');
    if (bitRaw != null) sizeLetter = 'X';
    const byteLen = { W: 2, B: 1, D: 4, X: 1 }[sizeLetter];

    if (sizeLetter === 'X') {
        if (bit < 7) return addr.slice(0, addr.length - 1) + String(bit + 1);
        bit = 0;
    }

    if (m[1]) { // форма DB<n>.DBx<offset>
        const prefix = `DB${m[1]}.DB${sizeLetter}${parseInt(m[3], 10) + byteLen}`;
        return sizeLetter === 'X' ? `${prefix}.${bit}` : prefix;
    }

    // форма <область><размер><смещение> (M, I, Q, SM, V — без буквы X у бита)
    const area = m[4];
    if (sizeLetter === 'X') return `${area}${parseInt(m[6], 10) + byteLen}.${bit}`;
    return `${area}${sizeLetter}${parseInt(m[6], 10) + byteLen}`;
}

async function ioCopyTag(id) {
    if (!ioSelConn) return ioStatusLine('Сначала выберите модуль подключения', true);
    const source = ioTags.find(t => t.id === (id != null ? id : ioSelTagId)) || ioTags[ioTags.length - 1];
    if (!source) return ioStatusLine('В текущем списке нет ни одной переменной', true);
    const taken = new Set(ioTags.map(t => t.name));
    const body = {
        id: 0, connection_id: ioSelConn,
        name: ioNextName(source.name, taken),
        address_str: ioNextAddress(source.address_str, source.data_type),
        data_type: source.data_type,
        scale: source.scale, offset_val: source.offset_val, unit: source.unit,
        group_name: source.group_name || 'Общие',
        log_interval_ms: source.log_interval_ms ?? 0, deadband: source.deadband ?? 0.0,
    };
    try {
        await apiPost('/api/tags', body);
        ioSelTagId = null; ioSelRows.clear();
        await ioSelectConn(ioSelConn); await fetchTags();
    } catch (e) { ioStatusLine(`Не удалось создать копию: ${e.message}`, true); }
}

// ------------------------------------------------------------------ экспорт/импорт дерева
// Файл сохраняет сервер (POST /api/export/file): в WebView2 оболочки
// pda-desktop скачивание по <a download> молча не доходит до пользователя.
// Возвращает реальный путь, который показываем в статусе.
async function ioExportFile(name, content) {
    const r = await fetch(`/api/export/file?name=${encodeURIComponent(name)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: content,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(text || `HTTP ${r.status}`);
    return JSON.parse(text);
}

/// Безопасное имя файла: убираем только то, что нельзя в имени файла
/// (кириллица в названиях модулей сохраняется).
function ioSafeFileName(name, ext) {
    const stem = String(name || '')
        .replace(/[\/:*?"<>|]+/g, '_')
        .replace(/^[.\s]+|[.\s]+$/g, '');
    return `${stem || 'pda_export'}.${ext}`;
}

async function ioExportTree() {
    try {
        const conns = await apiGet('/api/connections');
        const out = { version: '2.0', connections: [] };
        for (const c of conns) {
            const g = await apiGet(`/api/connections/${c.id}/groups`);
            const tags = await apiGet(`/api/connections/${c.id}/tags`);
            out.connections.push({
                name: c.name, driver_type: c.driver_type, enabled: c.enabled,
                poll_interval_ms: c.poll_interval_ms, config: c.config,
                groups: g.groups || [],
                tags: tags.map(t => ({ name: t.name, group_name: t.group_name || 'Общие',
                    address_str: t.address_str, data_type: t.data_type,
                    scale: t.scale, offset_val: t.offset_val, unit: t.unit,
                    log_interval_ms: t.log_interval_ms, deadband: t.deadband })),
            });
        }
        const j = await ioExportFile('pda_io_tree_backup.json', JSON.stringify(out, null, 2));
        ioStatusLine(`Экспортировано модулей: ${out.connections.length} → ${j.path}`);
    } catch (e) { ioStatusLine(`Ошибка экспорта: ${e.message}`, true); }
}

async function ioImportTree(file) {
    if (!file) return;
    try {
        const tree = JSON.parse(await file.text());
        if (!tree.connections) return alertBox('Ошибка', 'Файл не содержит connections!', true);
        const mode = await confirmBox('Очистить старое дерево и записать новое?\n\nДа — очистить, Нет — добавить к текущим', { yes: 'Очистить', no: 'Добавить', cancel: 'Отмена' });
        if (mode === null) { document.getElementById('io-import-file').value = ''; return; }
        if (mode === true) for (const c of ioConns) await apiDel(`/api/connections/${c.id}`);
        let nTags = 0;
        for (const c of tree.connections) {
            const r = await apiPost('/api/connections', {
                name: c.name, driver_type: c.driver_type, enabled: c.enabled ?? true,
                poll_interval_ms: c.poll_interval_ms ?? 100, config: c.config || {},
            });
            const cid = r.id;
            for (const grp of c.groups || []) { try { await apiPost(`/api/connections/${cid}/groups`, { name: grp }); } catch (e) {} }
            for (const t of c.tags || []) {
                await apiPost('/api/tags', { id: 0, connection_id: cid, name: t.name, address_str: String(t.address_str ?? '0'),
                    data_type: t.data_type ?? 'FLOAT', scale: t.scale ?? 1.0, offset_val: t.offset_val ?? 0.0,
                    unit: t.unit ?? '', group_name: t.group_name ?? 'Общие',
                    log_interval_ms: t.log_interval_ms ?? 0, deadband: t.deadband ?? 0.0 });
                nTags++;
            }
        }
        document.getElementById('io-import-file').value = '';
        ioSelGroup = null;
        await ioRefreshAll();
        alertBox('Успех', `Импортировано модулей: ${tree.connections.length}, переменных: ${nTags}`);
    } catch (e) { ioStatusLine(`Ошибка импорта: ${e.message}`, true); }
}

// ------------------------------------------------------------------ CSV
function csvSplit(sample) { return sample.includes(';') ? ';' : ','; }

function ioExportCsv() {
    if (!ioSelConn) return ioStatusLine('Сначала выберите модуль', true);
const lines = [['Name', 'Group', 'Address', 'Type', 'Scale', 'Offset', 'Unit', 'LogIntervalMs', 'Deadband'].join(';')];
    for (const t of ioTags) lines.push([t.name, t.group_name || 'Общие', t.address_str, t.data_type, t.scale, t.offset_val, t.unit || '', t.log_interval_ms ?? 0, t.deadband ?? 0].map(csvCell).join(';'));
    const conn = ioConns.find(c => c.id === ioSelConn);
    // BOM нужен Excel: иначе кириллица в CSV откроется «кракозябрами».
    ioExportFile(ioSafeFileName(conn.name + '_tags', 'csv'), '\ufeff' + lines.join('\r\n'))
        .then(j => ioStatusLine(`CSV сохранён: ${j.path}`))
        .catch(e => ioStatusLine(`Ошибка экспорта CSV: ${e.message}`, true));
}
function csvCell(v) { v = String(v ?? ''); return /[;"]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
// Период записи из CSV: пустое/некорректное значение = 0 (писать только по изменению).
function parseLogInterval(s) {
    const n = Number(String(s).replace(',', '.'));
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}
// Мёртвая зона из CSV: пустое/некорректное значение = 0. Запятая как
// десятичный разделитель — частая история в русском Excel.
function parseDeadband(s) {
    const n = Number(String(s).replace(',', '.'));
    return Number.isFinite(n) && n > 0 ? n : 0;
}

async function ioImportCsv(file) {
    if (!file) return;
    if (!ioSelConn) { document.getElementById('io-csv-file').value = ''; return ioStatusLine('Сначала выберите модуль загрузки', true); }
    try {
        const text = (await file.text()).replace(/^\ufeff/, '');
        const rows = parseCsv(text, csvSplit(text.slice(0, 2048)));
        const header = rows.shift().map(h => h.trim().toLowerCase());
        const idx = (keys) => header.findIndex(h => keys.includes(h));
        const idxLoose = (parts) => header.findIndex(h => parts.some(p => h.includes(p)));
        const col = { name: idx(['name']), group: idx(['group', 'группа']), addr: idx(['address', 'адрес']),
            type: idx(['type', 'тип']), scale: idx(['scale', 'масштаб']), off: idx(['offset', 'смещение']), unit: idx(['unit', 'ед']),
            log: idxLoose(['loginterval', 'log_interval', 'interval', 'период']),
            dead: idxLoose(['deadband', 'мёртв', 'мертв']) };
        const existing = Object.fromEntries(ioTags.map(t => [t.name, t]));
        let n = 0;
        for (const r of rows) {
            const get = (i) => (i >= 0 ? (r[i] || '').trim() : '');
            const name = get(col.name); if (!name) continue;
            const body = { connection_id: ioSelConn, name, id: existing[name] ? existing[name].id : 0,
                address_str: get(col.addr) || '0', data_type: get(col.type) || 'FLOAT',
                scale: Number(get(col.scale)) || 1.0, offset_val: Number(get(col.off)) || 0.0,
                unit: get(col.unit), group_name: get(col.group) || 'Общие',
                // Период записи из CSV; без колонки/пустое — 0 (только по изменению).
                // Мёртвая зона: колонки нет (старый CSV) — оставляем уже сохранённое,
                // иначе импорт обнулил бы настроенный порог.
                log_interval_ms: parseLogInterval(get(col.log)),
                deadband: col.dead >= 0 ? parseDeadband(get(col.dead))
                                        : (existing[name] ? existing[name].deadband ?? 0.0 : 0.0) };
            if (existing[name]) await apiPut(`/api/tags/${body.id}`, body);
            else await apiPost('/api/tags', body);
            n++;
        }
        document.getElementById('io-csv-file').value = '';
        await ioSelectConn(ioSelConn); await fetchTags();
        alertBox('Успех', `Обработано переменных: ${n}`);
    } catch (e) { ioStatusLine(`Ошибка импорта CSV: ${e.message}`, true); }
}

function parseCsv(text, delim) {
    const out = []; let row = [], field = '', q = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (q) { if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') q = false; else field += ch; }
        else if (ch === '"') q = true;
        else if (ch === delim) { row.push(field); field = ''; }
        else if (ch === '\n') { row.push(field); out.push(row); row = []; field = ''; }
        else if (ch !== '\r') field += ch;
    }
    if (field || row.length) { row.push(field); out.push(row); }
    return out;
}

// ===== Перетаскиваемая граница панели I/O (splitter) =====
(function initIoSplitter() {
    const splitter = document.getElementById('io-splitter');
    const left = document.querySelector('.io-left');
    if (!splitter || !left) return;

    const KEY = 'pda_io_left_width';
    const saved = parseInt(localStorage.getItem(KEY), 10);
    if (saved >= 200 && saved <= window.innerWidth * 0.6) left.style.width = saved + 'px';

    let dragging = false, startX = 0, startW = 0;

    splitter.addEventListener('mousedown', (e) => {
        e.preventDefault();
        dragging = true;
        startX = e.clientX;
        startW = left.offsetWidth;
        splitter.classList.add('active');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    });

    document.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const w = Math.max(200, Math.min(startW + dx, window.innerWidth * 0.6));
        left.style.width = w + 'px';
        splitter.dataset.width = w;
    });

    document.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        splitter.classList.remove('active');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        const w = parseInt(splitter.dataset.width, 10);
        if (w >= 200) localStorage.setItem(KEY, w);
    });
})();
