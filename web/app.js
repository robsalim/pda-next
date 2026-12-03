// Единый frontend PDA: Charts + Bits (uPlot), статус, live-WS, модальные диалоги.
// Логика графиков: Charts + Bits (uPlot), live-трансляция, курсоры X1/X2/ΔT.

// ---------------------------------------------------------------- API helpers
async function apiGet(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return res.json();
}
async function apiSend(method, path, body) {
    const res = await fetch(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* не JSON — текст ошибки */ }
    if (!res.ok) throw new Error((data && (data.error || data.detail)) || text || `${res.status}`);
    return data;
}
const apiPost = (p, b) => apiSend('POST', p, b);
const apiPut = (p, b) => apiSend('PUT', p, b);
const apiDel = (p) => apiSend('DELETE', p);

let allTags = [];
let driverTypes = [];      // /api/drivers/info -> types
let bitsByteSwap = localStorage.getItem('pda_bits_byteswap') === '1';
let mainChart = null;
let chartWindows = [];
let activeWindowId = null;
let bitsChart = null;
// Курсоры X1/X2 независимы для каждого графика: живут в win.cursors
// (окна Charts) и bitsCursors (вкладка Bits). Панель в шапке показывает
// курсоры активного графика.
function makeCursors() { return { x1: null, x2: null }; }
let bitsCursors = makeCursors();
let chartsPaused = false;
let bitsPaused = false;
// Режим «ЗУМ окна»: включённое выделение прямоугольником с увеличением по X и Y.
// Пока активен, live стоит на паузе, а Y-шкала зафиксирована (авто-Y выключен)
// до нажатия «🔍 100%».
let chartsRectZoom = false;
let bitsRectZoom = false;
// Режим «📌 Заметка»: включённый тумблер превращает клик по активному окну
// графика в добавление заметки в точку клика (X=время, Y=значение). Заметки
// привязаны к загруженному набору (activeSetName) и к окну, без набора —
// режим недоступен. Отдельный от rect-zoom: в режиме заметки rubber-band
// выключение по клику не нужно.
let chartsNoteMode = false;
// Имя загруженного набора — ключ для заметок на сервере. null, пока состав
// не загружен/не сохранён под именем (тогда заметки добавлять нельзя).
let activeSetName = null;
// Пока пользователь держит кнопку мыши на графике (rubber-band zoom uPlot'а,
// перетаскивание курсоров X1/X2, пан за ось), live-тик обязан молчать: иначе
// setData перетирает массивы посреди выделения, и рамка/курсор «прыгают».
// Счётчик — на вкладке может быть зажато несколько окон одновременно.
let mouseHeldCharts = 0;
let mouseHeldBits = 0;

function holdLive(chartType) {
    if (chartType === 'charts') mouseHeldCharts++;
    else mouseHeldBits++;
    // Отпустить мышь могут за пределами окна — снимаем по window-mouseup.
    window.addEventListener('mouseup', () => {
        if (chartType === 'charts') mouseHeldCharts = Math.max(0, mouseHeldCharts - 1);
        else mouseHeldBits = Math.max(0, mouseHeldBits - 1);
    }, { once: true });
}
let userZoomedCharts = false;
let userZoomedBits = false;
// Полный интервал последней загрузки (epoch-секунды) для кнопки «x→ 100%»:
// после зума t_start/t_end серверного ответа совпадают с видимым окном,
// поэтому «до-зумовый» интервал держим отдельно.
let bitsFullT0 = null, bitsFullT1 = null;
// Покрытие реальными точками и подавление хука при программной пересборке Bits.
let bitsCov = null;            // [t0, t1] — где лежат скачанные значения
let bitsLoadedSpan = 0;        // ширина окна, на которую посчитана сетка ответа
let bitsSuppressReload = false;
let bitsZoom = null;           // { last, timer, seq } для троттлинга догрузки


const COLORS = ['#667EEA', '#FF6384', '#4BC0C0', '#FF9F40', '#9966FF', '#FFCD56', '#00E676', '#E91E63'];

function cssVar(name) {
    return getComputedStyle(document.body).getPropertyValue(name).trim();
}
function themeColors() {
    return {
        axis: cssVar('--axis'), grid: cssVar('--grid'), plotBg: cssVar('--plot-bg'),
        text: cssVar('--text'), x1: cssVar('--x1'), x2: cssVar('--x2'),
    };
}
function updateThemeButton() {
    // Кнопка-иконка без подписи (как 🖥️/🌙 в m.html): только глиф текущего
    // состояния, пояснение — в title.
    const light = document.body.classList.contains('light');
    const b = document.getElementById('btn-theme');
    b.innerText = light ? '☀️' : '🌙';
    b.title = light ? 'Светлая тема — включить тёмную' : 'Тёмная тема — включить светлую';
}
// Нативная шапка окна (WebView2 в pda-desktop) рисуется Windows и сама про
// тему страницы ничего не знает — иначе над тёмным интерфейсом остаётся
// светлая полоса заголовка. pda-desktop слушает это сообщение и ставит
// окну тёмный/светлый режим (tao -> DWMWA_USE_IMMERSIVE_DARK_MODE).
function syncWindowTheme() {
    try {
        if (window.ipc) window.ipc.postMessage(document.body.classList.contains('light') ? 'theme:light' : 'theme:dark');
    } catch (e) { /* в браузере IPC нет — не ошибка */ }
}

function toggleTheme() {
    const light = document.body.classList.toggle('light');
    localStorage.setItem('pda_web_theme', light ? 'light' : 'dark');
    updateThemeButton();
    syncWindowTheme();
    chartWindows.forEach(w => rebuildChartWindow(w, false));
    if (bitsChart) reloadBits(false);
    refreshHeaderCursors();
}

// Ручной переход на мобильную мини-версию. Тот же обходной путь, что
// index.html?mobile=1 (см. шапку index.html): pda_mode=mobile запоминается,
// поэтому автоопределение по тач-экрану больше не нужен. Обратный путь —
// кнопка 🖥️ в m.html.
function switchToMobile() {
    try { localStorage.setItem('pda_mode', 'mobile'); } catch (e) { /* старый браузер */ }
    location.replace('m.html');
}

function initDateTimeInputs() {
    let now = new Date();
    let past = new Date(now.getTime() - 24 * 3600 * 1000);
    let toIsoStr = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    document.getElementById('charts-arch-start').value = toIsoStr(past);
    document.getElementById('bits-arch-start').value = toIsoStr(past);
}

async function onModeChange(tab) {
    let isLive = document.getElementById(`${tab}-mode`).value === 'Live';
    document.getElementById(`${tab}-live-panel`).style.display = isLive ? 'inline-flex' : 'none';
    document.getElementById(`${tab}-arch-panel`).style.display = isLive ? 'none' : 'inline-flex';
    // Смена режима сбрасывает окно, выбранное на мини-обзоре: дальше грузим
    // по полям «Начало» + «Длительность».
    clearArchWindow();
    if (!isLive) {
        // В Archive знать, где конец истории, полезнее чем «now − 24 часа»:
        // подставляем начало окна от последней записи, если дату не выбрали вручную.
        // Обзор суток перерисует reloadCharts(true) ниже.
        await refreshLastData();
        if (archLastMs != null && !userSetArchStart.has(tab)) {
            const durMs = getDurationMs(document.getElementById(`${tab}-arch-dur`).value);
            setArchStartValue(tab, archLastMs - durMs);
        }
    }
    if (tab === 'charts') reloadCharts(true);
    else reloadBits(true);
}

function togglePause(tab) {
    // Как в десктопе: на паузе кнопка подсвечивается зелёным «add»-чипсом
    if (tab === 'charts') {
        chartsPaused = !chartsPaused;
        const btn = document.getElementById('btn-pause-charts');
        btn.innerText = chartsPaused ? '▶ Продолжить' : '⏸ Пауза';
        btn.classList.toggle('btn-add', chartsPaused);
        btn.classList.toggle('btn-action', !chartsPaused);
        if (!chartsPaused) reloadCharts(false);
    } else {
        bitsPaused = !bitsPaused;
        const btn = document.getElementById('btn-pause-bits');
        btn.innerText = bitsPaused ? '▶ Продолжить' : '⏸ Пауза';
        btn.classList.toggle('btn-add', bitsPaused);
        btn.classList.toggle('btn-action', !bitsPaused);
        if (!bitsPaused) reloadBits(false);
    }
}

/// Режим «ЗУМ окна»: включает выделение прямоугольной области на графике с
/// увеличением по X И Y. На время выделения live стоит на паузе, а авто-Y
/// выключен — после зума Y-шкала держится до нажатия «🔍 100%».
function toggleRectZoom(tab) {
    const isCharts = tab === 'charts';
    if (isCharts) {
        chartsRectZoom = !chartsRectZoom;
        // Выделение прямоугольником — это работа с неподвижной картинкой:
        // ставим live на паузу (если ещё не на паузе).
        if (chartsRectZoom && !chartsPaused) togglePause('charts');
        updateRectZoomButton('charts');
        applyRectZoomToCharts(chartsRectZoom);
        chartsStatusLine(chartsRectZoom
            ? 'ЗУМ окна: выделите прямоугольник мышью (X и Y)'
            : 'ЗУМ окна выключен');
    } else {
        bitsRectZoom = !bitsRectZoom;
        if (bitsRectZoom && !bitsPaused) togglePause('bits');
        updateRectZoomButton('bits');
        applyRectZoomToBits(bitsRectZoom);
    }
}

function updateRectZoomButton(tab) {
    const btn = document.getElementById(`btn-rectzoom-${tab}`);
    if (!btn) return;
    const on = tab === 'charts' ? chartsRectZoom : bitsRectZoom;
    btn.classList.toggle('btn-add', on);
    btn.classList.toggle('btn-action', !on);
}

/// Применяет к курсорам всех окон режим выделения: y=true — тянуть рамку по
/// обеим осям, y=false — только по X (rubber-band zoom по времени).
function applyRectZoomToCharts(on) {
    for (const win of chartWindows) {
        const u = win.chart;
        if (!u || !u.cursor || !u.cursor.drag) continue;
        u.cursor.drag.x = true;
        u.cursor.drag.y = on;
        u.cursor.drag.setScale = true;
    }
}

function applyRectZoomToBits(on) {
    const u = bitsChart;
    if (!u || !u.cursor || !u.cursor.drag) return;
    u.cursor.drag.x = true;
    u.cursor.drag.y = on;
    u.cursor.drag.setScale = true;
}

/// Переключить режим заметки. Подсвечивает кнопку жёлтым, когда режим включён.
function toggleNoteMode() {
    chartsNoteMode = !chartsNoteMode;
    updateNoteModeButton();
    if (chartsNoteMode) {
        if (!activeSetName) {
            chartsStatusLine('Заметки: сначала сохраните или загрузите набор', true);
            chartsNoteMode = false;
            updateNoteModeButton();
            return;
        }
        chartsStatusLine('Режим заметки: кликните по графику для добавления');
    } else {
        chartsStatusLine('Режим заметки выключен');
    }
}

function updateNoteModeButton() {
    const btn = document.getElementById('btn-note-charts');
    if (!btn) return;
    btn.classList.toggle('btn-warn', chartsNoteMode);
    btn.classList.toggle('btn-action', !chartsNoteMode);
}

// Разбор подписи окна: полный цикл «15 мин» проверяем раньше «5 мин»,
// «12/24/72 часа» раньше «1 час».
function getDurationMs(text) {
    if (text.includes('15') && text.includes('мин')) return 15 * 60 * 1000;
    if (text.includes('5') && text.includes('мин')) return 5 * 60 * 1000;
    if (text.includes('12')) return 12 * 3600 * 1000;
    if (text.includes('24')) return 24 * 3600 * 1000;
    if (text.includes('72')) return 72 * 3600 * 1000;
    if (text.includes('4') && text.includes('час')) return 4 * 3600 * 1000;
    if (text.includes('1') && text.includes('час')) return 3600 * 1000;
    return 24 * 3600 * 1000;
}

function shiftArchive(tab, dir) {
    let input = document.getElementById(`${tab}-arch-start`);
    let durMs = getDurationMs(document.getElementById(`${tab}-arch-dur`).value);
    let curr = new Date(input.value);
    let next = new Date(curr.getTime() + (durMs * dir));
    let toIsoStr = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    input.value = toIsoStr(next);
    userSetArchStart.add(tab);
    clearArchWindow();
    if (tab === 'charts') reloadCharts(true);
    else reloadBits(true);
}

// ------------------------------------------------- Архив: метка последних данных + обзор суток
// archLastMs — epoch-мс самой свежей записи в data_points (null — база пуста).
// В режиме Archive показываем её в панели: видно, до какого момента вообще
// есть история, и не надо гадать с датой загрузки.
let archLastMs = null;
let archOverviewChart = null;
let archOverviewResize = null;
const userSetArchStart = new Set(); // где «Начало» выставили вручную — не подставляем
// Точное окно, выбранное мышью на мини-обзоре: {t0, t1} в epoch-секундах.
// Пока оно задано, архив грузится по нему, а не по «Начало + Длительность»
// (иначе выбор на обзоре «съезжал» до ближайшего значения списка).
let archWindow = null;

function clearArchWindow() { archWindow = null; }

/// Подставляет окно из обзора в панель: «Начало» = левая граница, а
/// ВАЖНО: панель «Начало / Длительность» НЕ трогаем. Она задаёт окно обзора,
/// и пользователь просил всегда видеть сверху и на мини-графике один и тот же
/// заданный диапазон. Выделение живёт только в archWindow и сужает графики;
/// вернуться к полному окну — кнопка «Загрузить архив» (она сбрасывает archWindow).
function setArchWindow(t0, t1) {
    if (!(t1 > t0)) return;
    archWindow = { t0, t1 };
}

function fmtArchTs(ms) {
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/// Окно обзора — ВСЕГДА «Начало» + «Длительность» из панели, независимо от
/// выделения на мини-графике: обзор не должен зумиться кнопкой «⤓ Выбранное»,
/// иначе пользователь теряет картину целиком.
function panelWindowMs(tab) {
    const startMs = new Date(document.getElementById(`${tab}-arch-start`).value).getTime();
    const durMs = getDurationMs(document.getElementById(`${tab}-arch-dur`).value);
    if (isNaN(startMs)) return null;
    return { t0: startMs, t1: startMs + durMs };
}

/// Текущее архивное окно в epoch-мс: точное выделение с мини-обзора, иначе
/// «Начало» + «Длительность» из панели.
function archWindowMs(tab) {
    if (tab === 'charts' && archWindow)
        return { t0: archWindow.t0 * 1000, t1: archWindow.t1 * 1000 };
    return panelWindowMs(tab);
}

/// Явная загрузка архива из панели: сбрасывает выделение с обзора, чтобы
/// вернуться к полному «Начало + Длительность».
function loadArchiveCharts() {
    clearArchWindow();
    reloadCharts(true);
}

function setLastDataHint(tab) {
    const el = document.getElementById(`${tab}-last-data`);
    if (!el) return;
    if (archLastMs == null) {
        el.textContent = 'Последних данных в базе нет';
        el.classList.add('st-warn');
    } else {
        el.textContent = `Последние данные: ${fmtArchTs(archLastMs)}`;
        el.classList.remove('st-warn');
    }
}

async function refreshLastData() {
    try {
        const r = await apiGet('/api/last');
        archLastMs = (r.t_last == null) ? null : Math.round(r.t_last * 1000);
    } catch (e) { /* БД может быть недоступна — не считаем это ошибкой графика */ }
    setLastDataHint('charts');
    setLastDataHint('bits');
}

function setArchStartValue(tab, ms) {
    const toIsoStr = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    document.getElementById(`${tab}-arch-start`).value = toIsoStr(new Date(ms));
}

function hideArchOverview() {
    archOverviewGaps = [];
    archOverviewRange = null;
    archOverviewUpdateSelHint();
    if (archOverviewChart) {
        archOverviewChart.destroy();
        archOverviewChart = null;
    }
    const wrap = document.getElementById('charts-arch-overview');
    if (wrap) wrap.style.display = 'none';
}

/// Мини-график по ТЕКУЩЕМУ архивному окну («Начало» + «Длительность» либо
/// точное выделение с обзора): сервер прореживает окно до MAX_POINTS бакетов,
/// поэтому обзор строится быстро даже на миллионах строк.
/// Раньше обзор был жёстко «сутки от последней записи» и его ось расходилась с
/// датой в панели — пользователь видел 10:00..19:00 при «Начало 30.10 20:15».
/// Выделение мышью + кнопка «⤓ Выбранное» сужают окно до выбранного участка.
async function loadArchOverview() {
    const wrap = document.getElementById('charts-arch-overview');
    const box = document.getElementById('uplot-arch-overview');
    if (!wrap || !box) return;
    const win = getActiveWindow();
    const tags = win ? win.signals.map(s => s.tag.id) : [];
    // Обзор строится по панели (Начало + Длительность), а не по выделению:
    // «⤓ Выбранное» сужает только графики, мини-график остаётся полным.
    const range = panelWindowMs('charts');
    if (document.getElementById('charts-mode').value !== 'Archive' || !tags.length || !range) {
        hideArchOverview();
        return;
    }
    wrap.style.display = 'flex';
    const startMs = range.t0, endMs = range.t1;
    archOverviewSetTitle(startMs, endMs);
    const url = `/api/series?tags=${encodeURIComponent(tags.join(','))}&t0=${(startMs / 1000).toFixed(3)}&t1=${(endMs / 1000).toFixed(3)}`;
    let resp = null;
    try { resp = await apiGet(url); } catch (e) { /* не критично: основной график не зависит от обзора */ }
    const byTag = new Map();
    for (const s of (resp && resp.series) || []) byTag.set(s.tag_id, s);
    const list = win.signals
        .map(sg => ({ tag: sg.tag, s: byTag.get(sg.tag.id) }))
        .filter(x => x.s && x.s.times && x.s.times.length);

    if (archOverviewChart) {
        archOverviewChart.destroy();
        archOverviewChart = null;
        box.querySelectorAll('canvas, .uplot').forEach(el => el.remove());
    }
    const data = list.length
        ? [list[0].s.times, ...list.map(x => x.s.values)]
        : [[], []];
    const seriesCfg = list.length
        ? [{ label: 'Time' }, ...list.map((x, i) => ({
            label: x.tag.name, stroke: COLORS[i % COLORS.length], width: 1,
        }))]
        // Окно без данных вовсе: линия не нужна, но обзор остаётся — весь он
        // залит красным, и это честная картинка «данных нет».
        : [{ label: 'Time' }, { label: 'нет данных', stroke: 'transparent' }];
    const tc = themeColors();
    // Окно обзора фиксируем до создания графика: хук draw рисует гэпы
    // сразу при первой отрисовке.
    archOverviewRange = { t0: startMs / 1000, t1: endMs / 1000 };
    archOverviewGaps = [];
    const u = new uPlot({
        width: box.clientWidth || 800,
        height: 100,
        scales: { x: { time: true, min: startMs / 1000, max: endMs / 1000 } },
        axes: [
            // Одна короткая ось времени внизу; Y скрываем — обзорные подписи только мешают.
            // uPlot ждёт от values() массив пар [метка, разделитель].
            { side: 2, size: 24, gap: 2, stroke: tc.axis, grid: { show: false },
              values: (u, ticks) => ticks.map(t => [fmtShortTick(t, (endMs - startMs) / 1000), ""]) },
            { show: false },
        ],
        series: seriesCfg,
        legend: { show: false },
        hooks: {
            // Рамка выделения живёт в DOM и остаётся поверх любой перерисовки,
            // а гэпы рисуем на canvas — после каждой отрисовки обзора.
            draw: [archOverviewDrawGaps],
        },
        // setScale:false — выделение мышью только рисует рамку (её и переносим
        // кнопкой «⤓ Выбранное»), а не зумит сам обзор суток.
        cursor: { drag: { x: true, y: false, setScale: false }, point: { show: false }, focus: { dist: () => 1e9 } },
    }, data, box);
    archOverviewChart = u;

    // Ресайз зоны графика должен тянуть за собой и мини-обзор.
    if (!archOverviewResize) {
        archOverviewResize = new ResizeObserver(() => {
            if (archOverviewChart && box.clientWidth)
                archOverviewChart.setSize({ width: box.clientWidth, height: 100 });
        });
        archOverviewResize.observe(box);
    }

    archOverviewWireDblClick(box);

    // Подсветка интервалов БЕЗ данных за то же окно. Ответ маленький
    // (пустые бакеты склеены в гэпы на сервере), поэтому обзор не тормозит.
    // Шаг бакета держим ~2.4 мин как в исходных сутках: сетка мельче была бы
    // гуще периода опроса, и «пропуском» выглядел бы каждый второй бакет.
    const gapBuckets = Math.max(20, Math.min(600, Math.round((endMs - startMs) / 144000)));
    try {
        const g = await apiGet(
            `/api/gaps?tags=${encodeURIComponent(tags.join(','))}` +
            `&t0=${(startMs / 1000).toFixed(3)}&t1=${(endMs / 1000).toFixed(3)}` +
            `&buckets=${gapBuckets}`
        );
        // Обзор могли пересоздать, пока шёл запрос — проверяем, что рисовать
        // гэпы всё ещё куда.
        if (archOverviewChart === u) {
            archOverviewGaps = (g && g.gaps) || [];
            u.redraw();
        }
    } catch (e) { /* нет подсветки — не беда: основной график от неё не зависит */ }
    archOverviewUpdateSelHint();
}

/// гэпы [[t0,t1], ...] и окно обзора — в epoch-секундах
let archOverviewGaps = [];
let archOverviewRange = null;

/// Прямоугольники гэпов в координатах canvas (device px) + индекс гэпа.
/// ВАЖНО: uPlot НЕ масштабирует ctx на devicePixelRatio (canvas шире в pxRatio
/// раз), а bbox и valToPos(..., can=true) — уже в device-пикселях.
/// Индекс нужен, чтобы двойной клик искал пропуск по тем же прямоугольникам,
/// которые реально нарисованы, а не по отдельному пересчёту времени.
function archOverviewGapRects(u) {
    if (!u || !archOverviewRange || !archOverviewGaps.length) return [];
    const { t0, t1 } = archOverviewRange;
    if (!(t1 > t0)) return [];
    const bb = u.bbox;
    const out = [];
    for (let i = 0; i < archOverviewGaps.length; i++) {
        const g = archOverviewGaps[i];
        const a = Math.max(g[0], t0), b = Math.min(g[1], t1);
        if (!(b > a)) continue;
        const x0 = Math.max(u.valToPos(a, 'x', true), bb.left);
        const x1 = Math.min(u.valToPos(b, 'x', true), bb.left + bb.width);
        if (x1 > x0) out.push({ i, x0, x1 });
    }
    return out;
}

/// Минимальная ширина подсветки: пропуск в один бакет суток это ~2 px, он
/// должен и видеться, и попадаться кликом.
const GAP_MIN_W_CSS = 3;
/// Допуск двойного клика по подсветке в CSS-пикселях в стороны от полосы.
const GAP_HIT_TOL_CSS = 8;

function archOverviewDrawGaps(u) {
    const rects = archOverviewGapRects(u);
    if (!rects.length) return;
    const ctx = u.ctx;
    const bb = u.bbox;
    const pr = uPlot.pxRatio || 1;
    const minW = GAP_MIN_W_CSS * pr;
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = '#ff3b30';
    for (const r of rects) {
        const w = Math.max(r.x1 - r.x0, minW);
        ctx.fillRect(r.x0 - (w - (r.x1 - r.x0)) / 2, bb.top, w, bb.height);
    }
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = '#ff3b30';
    ctx.lineWidth = pr;
    for (const r of rects) {
        const w = Math.max(r.x1 - r.x0, minW);
        const dx = r.x0 - (w - (r.x1 - r.x0)) / 2;
        ctx.strokeRect(dx + pr / 2, bb.top + pr / 2, Math.max(w - pr, 1), Math.max(bb.height - pr, 1));
    }
    ctx.restore();
}

/// Индекс пропуска под курсором: координату считаем в тех же device-пикселях,
/// что и нарисованная подсветка (canvas.width/getBoundingClientRect().width —
/// это и есть pxRatio, так что любой CSS zoom/масштаб ОС не страшен), и берём
/// ближайшую полосу с допуском ±8 px. Без допуска суточный пропуск в 2 px
/// мышью не поймать: клик приходился рядом и «не работал».
function archOverviewGapIndexAt(u, clientX) {
    const rects = archOverviewGapRects(u);
    if (!rects.length) return -1;
    const cv = u.ctx.canvas;
    const cr = cv.getBoundingClientRect();
    if (!cr.width) return -1;
    const x = (clientX - cr.left) * (cv.width / cr.width);
    const tol = GAP_HIT_TOL_CSS * (uPlot.pxRatio || 1);
    let best = -1, bestD = Infinity;
    for (const r of rects) {
        const d = x < r.x0 ? r.x0 - x : (x > r.x1 ? x - r.x1 : 0);
        if (d <= tol && d < bestD) { bestD = d; best = r.i; }
    }
    return best;
}

/// Двойной клик по красной подсветке — выделить весь пропуск рамкой, чтобы
/// «⤓ Выбранное» сразу применило окно по гэпу. Слушатель вешается на box, а не
/// на over: uPlot пересоздаёт свой DOM при каждой перерисовке обзора.
function archOverviewWireDblClick(box) {
    if (box._ovlWired) return;
    box._ovlWired = true;
    box.addEventListener('dblclick', (e) => {
        const u = archOverviewChart;
        if (!u || !u.over || !archOverviewGaps.length) return;
        const i = archOverviewGapIndexAt(u, e.clientX);
        if (i < 0) return;
        const g = archOverviewGaps[i];
        const l = u.valToPos(g[0], 'x');
        const r2 = u.valToPos(g[1], 'x');
        // select.left/width/top/height — CSS-пиксели (рамка выделения в DOM),
        // поэтому здесь valToPos без can=true и u.height вместо bbox.height.
        u.setSelect({ left: l, width: Math.max(r2 - l, 2), top: 0, height: u.height }, true);
    });
    // Курсор-подсказка: там, где двойной клик выделяет пропуск, он «рука».
    box.addEventListener('mousemove', (e) => {
        const u = archOverviewChart;
        const on = !!u && archOverviewGaps.length > 0 && archOverviewGapIndexAt(u, e.clientX) >= 0;
        const c = on ? 'pointer' : '';
        if (box.style.cursor !== c) box.style.cursor = c;
    });
}

/// Подпись под заголовком обзора: сколько интервалов без данных.
function archOverviewUpdateSelHint() {
    const el = document.getElementById('charts-arch-overview-note');
    if (!el) return;
    const n = archOverviewGaps.length;
    el.textContent = n
        ? `Красным подсвечены интервалы без данных: ${n}. Двойной клик по красной полосе (можно рядом) — выделить пропуск.`
        : '';
}

/// Заголовок обзора: показываем те же границы, что грузятся на основных
/// графиках, — по ним же строится ось и подсветка пропусков.
function archOverviewSetTitle(startMs, endMs) {
    const el = document.getElementById('charts-arch-overview-title');
    if (!el) return;
    const spanH = (endMs - startMs) / 3600e3;
    el.textContent = `Обзор окна ${fmtArchTs(startMs)} — ${fmtArchTs(endMs)} ` +
        `(${spanH >= 1 ? spanH.toFixed(spanH >= 10 ? 0 : 1) + ' ч' : Math.round(spanH * 60) + ' мин'}, прорежено). ` +
        `Выделите мышью область и нажмите «⤓ Выбранное».`;
}

/// Подпись метки оси обзора: при сутках достаточно «ЧЧ:ММ», при большем
/// окне (если когда-нибудь расширим) — «ДД.МЧ».
function fmtShortTick(sec, spanSec) {
    const d = new Date(sec * 1000);
    const p = n => String(n).padStart(2, '0');
    if (spanSec > 48 * 3600) return `${p(d.getDate())}.${p(d.getMonth() + 1)}`;
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/// Левая граница выделения на обзоре -> «Начало» архивного окна.
/// В uPlot 1.6 выделение лежит в u.select (свойства u.selection нет —
/// из-за этого кнопка раньше ничего не делала).
function applyArchOverviewSelection() {
    const u = archOverviewChart;
    const sel = u && u.select;
    if (!sel || !(sel.width > 2)) {
        alertBox('Обзор', 'Сначала выделите область мышью на мини-графике обзора');
        return;
    }
    const t0 = u.posToVal(sel.left, 'x');
    const t1 = u.posToVal(sel.left + sel.width, 'x');
    if (t0 == null || t1 == null || isNaN(t0) || isNaN(t1) || !(t1 > t0)) return;
    setArchWindow(t0, t1);
    // Снимаем рамку выделения: окно уже перенесено в панель.
    u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
    // skipOverview=true — мини-обзор НЕ пересобираем: он всегда показывает
    // полный диапазон из панели, а не выделенный кусок.
    reloadCharts(true, true);
    chartsStatusLine(`Окно из обзора: ${formatTime(t0)} — ${formatTime(t1)}`);
}


// курсоры этого графика обновляют шапку только если график активен
function refreshHeaderCursors() {
    if (activeTab === 'bits') updateCursorPanel(bitsCursors);
    else {
        const win = getActiveWindow();
        updateCursorPanel(win ? win.cursors : null);
    }
}

// Зелёная «рука» для пана за ось времени. Системный курсор 'grab' в Windows
// рисуется белым силуэтом — на светлой теме он невидим на белом же фоне оси.
// SVG-курсор: обводка берётся из --text (тёмная на светлой теме и наоборот),
// заливка — из --ok. Значения читаем при каждом вызове, поэтому курсор
// сам меняет цвет вместе с темой без пересоздания графика.
function okGreen() {
    return getComputedStyle(document.body).getPropertyValue('--ok').trim() || '#00E676';
}
function inkColor() {
    return getComputedStyle(document.body).getPropertyValue('--text').trim() || '#222';
}
function axisPanCursor(down) {
    const g = okGreen(), k = inkColor();
    // 24×24, hotspot (12,6): ладонь смотрит на курсор.
    const svg = down
        ? `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">` +
          `<path d="M6.5 12V9.2a1.5 1.5 0 0 1 3 0v1.6M12 10.4V8.2a1.5 1.5 0 0 1 3 0v2.2M17.5 10.6V9.4a1.5 1.5 0 0 1 3 0v4.1c0 3.3-2.7 6-6 6h-1.2c-2 0-3.4-.8-4.6-2.4l-2.35-3.15a1.4 1.4 0 0 1 2.15-1.8l.85.9Z" ` +
          `fill="${g}" stroke="${k}" stroke-width="1.3" stroke-linejoin="round"/></svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">` +
          `<path d="M7 12V6.6a1.5 1.5 0 0 1 3 0V11m0-5.9a1.5 1.5 0 0 1 3 0V11m0-4.4a1.5 1.5 0 0 1 3 0V11m0-2.9a1.5 1.5 0 0 1 3 0v6.4c0 3.6-2.6 6.6-6.2 6.6-3 0-4.8-1.6-6.2-4L5 13.6c-.8-1.4 1.2-2.6 2.2-1.4l.8 1Z" ` +
          `fill="${g}" stroke="${k}" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 12 6, ${down ? 'grabbing' : 'grab'}`;
}

// ---------------------------------------------------------------- заметки на графике
//
// Заметка = маркер в точке (X=время, Y=значение) + всегда видимый текст.
// Привязана к загруженному набору (activeSetName) и к окну (win.notes).
// Отрисовка идёт через hooks.draw плагина: на экране заметки рисуются сами,
// а экспорт в тёмной теме берёт этот же canvas, поэтому дорисовка ему не
// нужна. Для PDF/светлой темы (uPlot пересоздаётся без плагинов) есть
// drawNotesOnChart, вызываемая напрямую.

/// Максимальная ширина текстового блока заметки в CSS-пикселях.
const NOTE_TEXT_MAX_W = 180;

/// Перенос текста заметки на строки по словам, шириной не больше maxW (px).
function wrapNoteText(ctx, text, maxW) {
    const out = [];
    for (const raw of String(text).split('\n')) {
        const words = raw.split(/\s+/).filter(Boolean);
        if (!words.length) { out.push(''); continue; }
        let line = '';
        for (const w of words) {
            const test = line ? line + ' ' + w : w;
            if (ctx.measureText(test).width > maxW && line) { out.push(line); line = w; }
            else line = test;
        }
        if (line) out.push(line);
    }
    return out.length ? out : [''];
}

/// Рисует заметки на ctx графика u (ctx = u.ctx). lightMode — цвета под светлую
/// тему (для PDF). Координаты ctx в device-пикселях, поэтому размеры умножаем
/// на pxRatio (uPlot не масштабирует ctx).
function drawNotesOnChart(u, notes, lightMode) {
    if (!notes || !notes.length) return;
    const ctx = u.ctx;
    const bb = u.bbox;
    const pr = uPlot.pxRatio || 1;
    // Цвета под обе темы: маркер жёлто-оранжевый (виден и на белом, и на тёмном),
    // подложка полупрозрачная, текст — цветом освещения текущей темы.
    const ink = lightMode ? '#111111' : (cssVar('--text') || '#ffffff');
    const accent = lightMode ? '#B26A00' : '#FFCD56';
    const bg = lightMode ? 'rgba(255,255,255,0.9)' : 'rgba(20,20,20,0.8)';
    const lineH = 14 * pr;
    const padX = 5 * pr, padY = 3 * pr;
    ctx.save();
    ctx.font = `${11 * pr}px sans-serif`;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    for (const n of notes) {
        const px = u.valToPos(n.x, 'x', true);
        const py = u.valToPos(n.y, 'y', true);
        if (px < bb.left || px > bb.left + bb.width) continue;   // вне окна по X
        // Маркер — кружок в точке.
        ctx.fillStyle = accent;
        ctx.strokeStyle = lightMode ? '#7a4a00' : '#000';
        ctx.lineWidth = pr;
        ctx.beginPath();
        ctx.arc(px, py, 4 * pr, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        // Текст с подложкой: по возможности над маркером, иначе под ним.
        const lines = wrapNoteText(ctx, n.text, NOTE_TEXT_MAX_W * pr);
        let tw = 0;
        for (const ln of lines) tw = Math.max(tw, ctx.measureText(ln).width);
        const boxW = tw + padX * 2;
        const boxH = lines.length * lineH + padY * 2;
        let bx = px + 8 * pr;
        if (bx + boxW > bb.left + bb.width) bx = px - 8 * pr - boxW;
        bx = Math.max(bb.left, Math.min(bx, bb.left + bb.width - boxW));
        let by = py - boxH - 6 * pr;
        if (by < bb.top) by = py + 6 * pr;
        ctx.fillStyle = bg;
        ctx.fillRect(bx, by, boxW, boxH);
        ctx.strokeStyle = accent;
        ctx.strokeRect(bx + pr / 2, by + pr / 2, boxW - pr, boxH - pr);
        ctx.fillStyle = ink;
        for (let i = 0; i < lines.length; i++)
            ctx.fillText(lines[i], bx + padX, by + padY + i * lineH);
    }
    ctx.restore();
}

/// Экспортная дорисовка заметок на готовом ctx (светлая тема PDF/PNG), где u —
/// временный uPlot с теми же осями, что и картинка.
function drawNotesExport(ctx, u, notes) {
    if (!notes || !notes.length) return;
    const save = ctx.save;
    // drawNotesOnChart работает через u.ctx; временно подменяем, чтобы
    // использовать ту же логику позиционирования и переноса.
    const orig = u.ctx;
    try { u.ctx = ctx; drawNotesOnChart(u, notes, true); }
    finally { u.ctx = orig; }
}

/// Плагин заметок: рисует win.notes на каждом кадре и перехватывает клики
/// (создание в режиме заметки, редактирование по клику на маркер).
function notesPlugin(win) {
    return {
        hooks: {
            ready: (u) => {
                const plot = u.root.querySelector('.u-over');
                if (!plot) return;
                // Capture на u.root: срабатывает раньше bubble-клика uPlot (X1)
                // и раньше rubber-band, поэтому можем подавить их для заметки.
                u.root.addEventListener('click', (e) => {
                    if (e.button !== 0) return;
                    const rect = plot.getBoundingClientRect();
                    if (e.clientX < rect.left || e.clientX > rect.right ||
                        e.clientY < rect.top || e.clientY > rect.bottom) return;
                    const w = chartWindows.find(x => x.chart === u);
                    if (!w || w.id !== activeWindowId || !activeSetName) return;
                    // Режим заметки: клик = новая заметка в точке.
                    if (chartsNoteMode) {
                        e.preventDefault();
                        e.stopPropagation();
                        const x = u.posToVal(e.clientX - rect.left, 'x');
                        const y = u.posToVal(e.clientY - rect.top, 'y');
                        if (x == null || y == null) return;
                        openNoteCreateDialog(w, x, y);
                        return;
                    }
                    // Обычный режим: клик по маркеру = открыть заметку.
                    const hit = noteHit(u, w.notes, e.clientX, e.clientY);
                    if (hit) {
                        e.preventDefault();
                        e.stopPropagation();
                        openNoteEditDialog(w, hit);
                    }
                }, true);
            },
            draw: (u) => drawNotesOnChart(u, win.notes, document.body.classList.contains('light')),
        }
    };
}

/// Заметка под курсором: курсор рядом с маркером (радиус допуска) или внутри
/// текстовой плашки. Возвращает объект заметки или null.
function noteHit(u, notes, clientX, clientY) {
    if (!notes || !notes.length) return null;
    const cv = u.ctx.canvas;
    const cr = cv.getBoundingClientRect();
    if (!cr.width) return null;
    const scale = cv.width / cr.width;          // CSS-px -> device-px
    const dx = (clientX - cr.left) * scale;
    const dy = (clientY - cr.top) * scale;
    const pr = uPlot.pxRatio || 1;
    const bb = u.bbox;
    const lineH = 14 * pr, padX = 5 * pr, padY = 3 * pr;
    u.ctx.save();
    u.ctx.font = `${11 * pr}px sans-serif`;
    for (const n of notes) {
        const px = u.valToPos(n.x, 'x', true);
        const py = u.valToPos(n.y, 'y', true);
        if (px < bb.left || px > bb.left + bb.width) continue;
        if (Math.hypot(dx - px, dy - py) <= 8 * pr) { u.ctx.restore(); return n; }
        const lines = wrapNoteText(u.ctx, n.text, NOTE_TEXT_MAX_W * pr);
        let tw = 0;
        for (const ln of lines) tw = Math.max(tw, u.ctx.measureText(ln).width);
        const boxW = tw + padX * 2, boxH = lines.length * lineH + padY * 2;
        let bx = px + 8 * pr;
        if (bx + boxW > bb.left + bb.width) bx = px - 8 * pr - boxW;
        bx = Math.max(bb.left, Math.min(bx, bb.left + bb.width - boxW));
        let by = py - boxH - 6 * pr;
        if (by < bb.top) by = py + 6 * pr;
        if (dx >= bx && dx <= bx + boxW && dy >= by && dy <= by + boxH) { u.ctx.restore(); return n; }
    }
    u.ctx.restore();
    return null;
}

function wheelZoomPlugin(chartType, cursors) {
    return {
        hooks: {
        ready: u => {
                let plot = u.root.querySelector(".u-over");
                // Любое взаимодействие с графиком (зум колесом, выделение рамкой,
                // пан за ось, drag курсора, клик) делает это окно АКТИВНЫМ —
                // раньше активация шла только по отдельному клику по окну, и при
                // зуме на неактивном окне панель курсоров/кнопок относилась не к нему.
                const activate = () => {
                    if (chartType !== 'charts') return;
                    const w = chartWindows.find(x => x.chart === u);
                    if (w && w.id !== activeWindowId) selectChartWindow(w.id);
                };
                // Зум по колесу применяется МГНОВЕННО на каждое событие, как в
                // pyqtgraph. Раньше здесь был debounce 150 мс и один шаг
                // масштаба на пачку событий — вращение ощущался «вязким».
                // Множитель считается от величины дельты, а не только от знака,
                // поэтому колесо с мелким шагом крутит так же плавно.
                plot.addEventListener("wheel", e => {
                    e.preventDefault();
                    activate();
                    if (chartType === 'charts') userZoomedCharts = true;
                    else userZoomedBits = true;
                    let d = e.deltaY;
                    if (e.deltaMode === 1) d *= 32;        // строки прокрутки
                    else if (e.deltaMode === 2) d *= 400;  // страницы
                    // Срезаем «удары» тачпада/инерционного скролла, иначе шкала
                    // перекидывается через весь интервал за один шаг.
                    d = Math.max(-240, Math.min(240, d));
                    const k = Math.pow(1.0022, d);
                    const left = e.clientX - plot.getBoundingClientRect().left;
                    const anchor = u.posToVal(left, "x");
                    const xMin = u.scales.x.min, xMax = u.scales.x.max;
                    const delta = xMax - xMin;
                    const next = Math.max(0.1, delta * k);
                    const ratio = (anchor - xMin) / delta;
                    u.setScale("x", { min: anchor - ratio * next, max: anchor + (1 - ratio) * next });
                }, { passive: false });
                plot.addEventListener("dblclick", () => resetZoom(u));

                // Rubber-band zoom uPlot'а (выделение рамкой на plot-области):
                // на всё время удержания ЛКМ live-тик ставим на паузу.
                // capture-слушатель курсоров ниже вызывает stopPropagation()
                // только для своих случаев, так что сюда приходит чистый
                // «графический» mousedown.
                plot.addEventListener("mousedown", e => {
                    activate();
                    if (e.button === 0 && !dragCursor) holdLive(chartType);
                });


                // Перетаскивание за ось времени (как в pyqtgraph: график тянут
                // мышью за саму ось). Ось — отдельный DOM-элемент uPlot, поэтому
                // обработчики свои; подгрузку данных делает хук setScale.
                const axisEl = u.axes[0] && u.axes[0]._el;
                if (axisEl) {
                    axisEl.style.cursor = axisPanCursor(false);
                    axisEl.title = 'Потяните за ось времени, чтобы сдвинуть окно';
                    axisEl.addEventListener('mousedown', e => {
                        if (e.button !== 0) return;
                        e.preventDefault();
                        activate();
                        // bbox в device-пикселях, координаты мыши — CSS-пиксели.
                        // pxRatio — свойство экземпляра uPlot (не namespace):
                        // на экране 125%/150% без деления пан ехал бы быстрее курсора.
                        const bbW = u.bbox.width / (u.pxRatio || 1);
                        const span = u.scales.x.max - u.scales.x.min;
                        const startX = e.clientX, min0 = u.scales.x.min, max0 = u.scales.x.max;
                        if (chartType === 'charts') userZoomedCharts = true;
                        else userZoomedBits = true;
                        axisEl.style.cursor = axisPanCursor(true);
                        document.body.style.userSelect = 'none';
                        holdLive(chartType);
                        const onMove = (ev) => {
                            const dt = -((ev.clientX - startX) / bbW) * span;
                            u.setScale('x', { min: min0 + dt, max: max0 + dt });
                        };
                        const onUp = () => {
                            window.removeEventListener('mousemove', onMove);
                            window.removeEventListener('mouseup', onUp);
                            axisEl.style.cursor = axisPanCursor(false);
                            document.body.style.userSelect = '';
                        };
                        window.addEventListener('mousemove', onMove);
                        window.addEventListener('mouseup', onUp);
                    });
                }

                // Ручной масштаб по Y (только Charts): колесо над шкалой значений
                // зумит Y вокруг курсора, перетаскивание шкалы двигает окно по Y
                // (pyqtgraph: ItemIsMovable на оси + mouse zoom). Флаг win.yManual
                // ставит хук setScale — live-тик с тех пор НЕ автофитит Y, а
                // «y A»/dblclick по шкале возвращают автомасштаб.
                if (chartType === 'charts') {
                    const yAxisEl = u.axes[1] && u.axes[1]._el;
                    if (yAxisEl) {
                        yAxisEl.style.cursor = axisPanCursor(false);
                        yAxisEl.title = 'Колесо — масштаб по Y, перетащить — сдвиг по Y, двойной клик — авто';
                        yAxisEl.addEventListener('wheel', e => {
                            e.preventDefault();
                            activate();
                            const w = chartWindows.find(x => x.chart === u);
                            let d = e.deltaY;
                            if (e.deltaMode === 1) d *= 32;
                            else if (e.deltaMode === 2) d *= 400;
                            d = Math.max(-240, Math.min(240, d));
                            const k = Math.pow(1.0022, d);
                            const yMin = u.scales.y.min, yMax = u.scales.y.max;
                            const span = yMax - yMin;
                            if (!(span > 0)) return;
                            // Якорь — точка под курсором: у вертикальной шкалы
                            // позиция меряется от ВЕРХА (max), поэтому ratio
                            // считаем от max, а не от min (как по X).
                            const top = e.clientY - plot.getBoundingClientRect().top;
                            const anchor = u.posToVal(top, "y");
                            if (anchor == null) return;
                            const next = span * k;
                            const ratio = (yMax - anchor) / span;
                            const yNew = { min: anchor - (1 - ratio) * next, max: anchor + ratio * next };
                            // Включаем ручной РЕЖИМ СРАЗУ (auto:false на y-scale),
                            // иначе uPlot пересчитает Y при следующем пан-зуме X.
                            if (w) setYManual(w, true, yNew);
                            u.setScale("y", yNew);
                        }, { passive: false });
                        yAxisEl.addEventListener('mousedown', e => {
                            if (e.button !== 0) return;
                            e.preventDefault();
                            activate();
                            // bbox в device-пикселях, мышь — CSS-пиксели (pxRatio —
                            // экземплярное свойство, см. пан по оси времени).
                            const bbH = u.bbox.height / (u.pxRatio || 1);
                            const span = u.scales.y.max - u.scales.y.min;
                            if (!(bbH > 0) || !(span > 0)) return;
                            const startY = e.clientY, min0 = u.scales.y.min, max0 = u.scales.y.max;
                            const w = chartWindows.find(x => x.chart === u);
                            // Ручной режим с ТЕКУЩИМ диапазоном: даже если мышь
                            // так и не сдвинется, Y перестаёт зависеть от X-зума.
                            if (w) setYManual(w, true, { min: min0, max: max0 });
                            yAxisEl.style.cursor = axisPanCursor(true);
                            document.body.style.userSelect = 'none';
                            holdLive(chartType);
                            const onMove = (ev) => {
                                // Тянем вниз -> содержимое едет вниз -> видимый
                                // диапазон смещается вверх (min/max растут).
                                const dv = ((ev.clientY - startY) / bbH) * span;
                                const yPan = { min: min0 + dv, max: max0 + dv };
                                if (w) w.yRange = yPan;
                                u.setScale('y', yPan);
                            };
                            const onUp = () => {
                                window.removeEventListener('mousemove', onMove);
                                window.removeEventListener('mouseup', onUp);
                                yAxisEl.style.cursor = axisPanCursor(false);
                                document.body.style.userSelect = '';
                            };
                            window.addEventListener('mousemove', onMove);
                            window.addEventListener('mouseup', onUp);
                        });
                        // Двойной клик по шкале — вернуть автомасштаб Y, не
                        // трогая зум по времени (dblclick по полю — общий сброс).
                        yAxisEl.addEventListener('dblclick', e => {
                            e.preventDefault();
                            e.stopPropagation();
                            const w = chartWindows.find(x => x.chart === u);
                            if (w) autoScaleYWindow(w);
                        });
                    }
                }


                // Перетаскивание курсоров X1/X2 (аналог movable InfiniteLine из chart_widget.py).
                // Capture-слушатель на u.root срабатывает ДО обработчика uPlot на .u-over:
                // если мышь рядом с линией курсора, гасим rubber-band zoom и тащим курсор сами.
                let dragCursor = null;   // 'x1' | 'x2'
                let suppressClick = false;
                const nearCursor = (px) => {
                    for (const name of ['x1', 'x2']) {
                        const cx = cursors[name];
                        if (cx == null) continue;
                        if (Math.abs(u.valToPos(cx, 'x', true) - px) <= 6) return name;
                    }
                    return null;
                };
                // Именованные функции для корректного удаления слушателей при mouseup
                // (иначе при каждом rebuildChartWindow накапливаются замыкания на uPlot
                // и DOM-элементы → утечка памяти до 5 ГБ за пару часов).
                const onCursorMove = (ev) => {
                    if (!dragCursor) return;
                    const left = ev.clientX - plot.getBoundingClientRect().left;
                    cursors[dragCursor] = u.posToVal(left, "x");
                    refreshHeaderCursors();
                    u.redraw();
                };
                const onCursorUp = () => {
                    if (!dragCursor) return;
                    dragCursor = null;
                    document.body.style.userSelect = '';
                    window.removeEventListener("mousemove", onCursorMove);
                    window.removeEventListener("mouseup", onCursorUp);
                    // click после mouseup может не прийти (отпустили вне plot) —
                    // снимаем флаг, чтобы он не «съел» следующий обычный клик
                    setTimeout(() => { suppressClick = false; }, 0);
                };
                u.root.addEventListener("mousedown", e => {
                    const rect = plot.getBoundingClientRect();
                    // DOMRect.contains по стандарту принимает координаты, но Blink
                    // (Edge/Chrome) его не реализует — typeof rect.contains ===
                    // "undefined", и каждый mousedown падал с TypeError. Ручная
                    // проверка границ работает во всех браузерах.
                    if (e.clientX < rect.left || e.clientX > rect.right ||
                        e.clientY < rect.top || e.clientY > rect.bottom) return;
                    activate();
                    // Перетаскивание возможно только за свою линию: ЛКМ — X1, ПКМ — X2
                    const near = nearCursor(e.clientX - rect.left);
                    dragCursor = ((e.button === 0 && near === 'x1') || (e.button === 2 && near === 'x2')) ? near : null;
                    if (!dragCursor) return;
                    e.preventDefault();
                    e.stopPropagation();
                    suppressClick = true;
                    document.body.style.userSelect = 'none';
                    holdLive(chartType);
                    window.addEventListener("mousemove", onCursorMove);
                    window.addEventListener("mouseup", onCursorUp);
                }, true);

                // ЛКМ -> X1, ПКМ -> X2 (на каждом графике свои)
                plot.addEventListener("click", e => {
                    if (suppressClick) { suppressClick = false; return; }
                    activate();
                    cursors.x1 = u.posToVal(e.clientX - plot.getBoundingClientRect().left, "x");
                    refreshHeaderCursors();
                    u.redraw();
                });
                plot.addEventListener("contextmenu", e => {
                    e.preventDefault();
                    activate();
                    cursors.x2 = u.posToVal(e.clientX - plot.getBoundingClientRect().left, "x");
                    refreshHeaderCursors();
                    u.redraw();
                });
            },
            draw: u => {
                // У каждого графика свои курсоры (cursors из замыкания) —
                // линии видны на всех окнах одновременно и не связаны между собой.
                let ctx = u.ctx, top = u.bbox.top, height = u.bbox.height;
                ctx.save();
                const tc = themeColors();
                for (const [cx, lbl, color] of [[cursors.x1, 'X1', tc.x1], [cursors.x2, 'X2', tc.x2]]) {
                    if (cx == null) continue;
                    let xPos = u.valToPos(cx, "x", true);
                    if (xPos >= u.bbox.left && xPos <= u.bbox.left + u.bbox.width) {
                        ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.setLineDash([5, 4]);
                        ctx.beginPath(); ctx.moveTo(xPos, top); ctx.lineTo(xPos, top + height); ctx.stroke();
                        ctx.fillStyle = color; ctx.font = "bold 11px sans-serif"; ctx.fillText(lbl, xPos + 4, top + 14);
                    }
                }
                ctx.restore();
            }
        }
    };
}

// Инициализация курсоров на 5%/95% диапазона (как cursor_x1/x2 setValue в update_data(force_fit)).
// Каждый график получает свои значения независимо.
function initCursorsFromRange(cursors, tMin, tMax, forceFit) {
    if (cursors.x1 == null || cursors.x2 == null || forceFit) {
        const span = tMax - tMin;
        cursors.x1 = tMin + span * 0.05;
        cursors.x2 = tMax - span * 0.05;
    }
}

function resetZoom(u) {
    if (!u) return;
    // Ищем окно графика: сброс масштаба должен вернуть ПОЛНЫЙ интервал последней
    // загрузки (span/archive), а не только авто-фит к уже суженным данным.
    const win = chartWindows.find(w => w.chart === u);
    if (win) {
        if (win.id === activeWindowId) userZoomedCharts = false;
        win.zoomed = false;
        // Сбрасываем режим «ЗУМ окна»: авто-Y возвращается, live снимается с паузы.
        if (chartsRectZoom) { chartsRectZoom = false; updateRectZoomButton('charts'); applyRectZoomToCharts(false); }
        // Полная перезагрузка для одного окна: reloadWindowRange не подходит,
        // он тянет видимый зум. Дёргаем reloadCharts(true) — он пересоздаст
        // все окна, но это единственный источник полного диапазона.
        reloadCharts(true);
        return;
    }
    if (u === bitsChart) userZoomedBits = false;
    u.setData(u.data, true);
}

/// Полный интервал последней загрузки окна: после зума sig.t_start/t_end
/// перезаписываются видимым окном (reloadWindowRange), поэтому «полную картину»
/// держим отдельно. Без него кнопка «A X» показывала бы уже суженный интервал.
function fullRangeOf(win) {
    if (win.fullT0 != null && win.fullT1 != null && win.fullT1 > win.fullT0)
        return [win.fullT0, win.fullT1];
    const times = win.signals[0] && win.signals[0].times;
    if (times && times.length) return [times[0], times[times.length - 1]];
    return null;
}

/// Автомасштаб по X — вписать весь загруженный интервал (аналог кнопки «A» в
/// pyqtgraph). В отличие от «🔍 100%» не пересоздаёт график и не ждёт ответа
/// сервера: шкала возвращается сразу, а данные на полный интервал догружает
/// хук setScale.
function autoScaleX() {
    const win = getActiveWindow();
    if (!win || !win.chart) return;
    const r = fullRangeOf(win);
    if (!r) return;
    // Флаг для хука setScale (он асинхронный): иначе он вернёт zoomed=true после
    // того, как мы его сбросили, и кнопка «x→ 100%» выглядела бы неработающей.
    win.autoScaleExit = true;
    win.chart.setScale('x', { min: r[0], max: r[1] });
    win.zoomed = false;
    if (win.id === activeWindowId) userZoomedCharts = false;
}

/// Включить/выключить ручной масштаб Y.
/// При on=true uPlot перестаёт сам пересчитывать Y при зуме/пане по времени
/// (иначе пан за ось X «замыливал» ручной диапазон).
/// При on=false — uPlot снова автофитит Y (live-тик, рамочный зум, dblclick).
function setYManual(win, on, range) {
    if (!win || !win.chart) return;
    win.yManual = on;
    win.yRange = on ? range : null;
    const sc = win.chart.scales.y;
    if (sc) sc.auto = () => !on;
}

/// Автомасштаб по Y — вписать кривые в ТЕКУЩЕЕ окно по X (в pyqtgraph это
/// enableAutoRange(axis='y')). Нужно после того, как по времени приблизили
/// узкий участок и кривая упёрлась в край графика.
/// Снимает ручной режим Y: setScale('y') внутри fitYToVisible гасим
/// suppressReload — иначе асинхронный хук setScale вернул бы yManual=true
/// сразу после нашего сброса (и auto:true восстановится через setYManual).
function autoScaleYWindow(win) {
    if (!win || !win.chart) return;
    setYManual(win, false, null);
    win.suppressReload = true;
    fitYToVisible(win.chart);
    Promise.resolve().then(() => { if (win.chart) win.suppressReload = false; });
}

function autoScaleY() {
    autoScaleYWindow(getActiveWindow());
}

/// Перенести временные границы АКТИВНОГО окна графика на все остальные окна.
/// Интервал берётся из канвы (u.scales.x), а не из fullRangeOf: нужен именно
/// тот участок, который оператор разглядывает сейчас, а не весь загруженный.
/// Окна без сигналов пропускаем — масштабировать нечего. Догрузка данных под
/// новый интервал не нужна руками: setScale дёргает хук setScale, а он сам
/// зовёт scheduleZoomReload, если окно вышло за загруженное покрытие.
function syncZoomToAll() {
    const src = getActiveWindow();
    if (!src || !src.chart) { chartsStatusLine('Перенос масштаба: нет активного графика', true); return; }
    let t0 = src.chart.scales.x.min, t1 = src.chart.scales.x.max;
    if (!(t1 > t0)) {
        const r = fullRangeOf(src);        // окно на авто-шкале — берём загруженный интервал
        if (!r) { chartsStatusLine('Перенос масштаба: у активного графика нет данных', true); return; }
        [t0, t1] = r;
    }
    const targets = chartWindows.filter(w => w !== src && w.chart && w.signals.length);
    if (!targets.length) { chartsStatusLine('Перенос масштаба: других графиков с сигналами нет'); return; }
    for (const w of targets) {
        // Флаг ставим сами: хук setScale может не отработать, если в этот момент
        // идёт live-тик (suppressReload), а окно после переноса точно ЗУМИРОВАНО.
        w.zoomed = true;
        w.chart.setScale('x', { min: t0, max: t1 });
        // НЕ вызываем scheduleZoomReload здесь — setScale откладывает обновление
        // границ в микрозадачу (microTask(_commit)), и границы ещё старые.
        // Хук setScale срабатывает ВНУТРИ setScales, ГДЕ границы уже обновлены —
        // он сам вызовет scheduleZoomReload с правильными границами.
    }
    if (src.id === activeWindowId) userZoomedCharts = true;
    chartsStatusLine(`Масштаб ${formatTime(t0)} — ${formatTime(t1)} перенесён на ${targets.length} гр.`);
}


/// Автомасштаб по времени для графика бит. Интервал загрузки помним отдельно:
/// после зума payload.t_start/t_end перезаписываются видимым окном.
function autoScaleXBits() {
    if (!bitsChart) return;
    if (bitsFullT0 == null || bitsFullT1 == null) return;
    bitsChart.setScale('x', { min: bitsFullT0, max: bitsFullT1 });
    userZoomedBits = false;
}



function fitYToVisible(u) {
    if (!u || !u.data || u.data.length < 2 || !u.data[0] || !u.data[0].length) return;
    const t0 = u.scales.x.min, t1 = u.scales.x.max;
    let lo = Infinity, hi = -Infinity;
    // Границы видимого окна в индексы массива (uPlot ищет по оси X сам).
    const a = Math.max(0, u.valToIdx(t0) - 1);
    const b = Math.min(u.data[0].length - 1, u.valToIdx(t1) + 1);
    // Битовые дорожки рисуем в пикселях (см. bitLanePaths) — их 0/1 в
    // автомасштаб Y не пускаем, иначе аналоговые кривые сплющиваются к середине.
    const w = chartWindows.find(x => x.chart === u);
    const bitSi = w && w.bitSi ? new Set(w.bitSi) : null;
    for (let i = 1; i < u.data.length; i++) {
        if (bitSi && bitSi.has(i)) continue;
        const vals = u.data[i];
        if (!vals) continue;
        for (let j = a; j <= b; j++) {
            const v = vals[j];
            if (v == null) continue;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
        }
    }
    if (lo === Infinity) return;             // в окне нет ни одной точки
    if (!(hi > lo)) { lo -= 1; hi += 1; }    // горизонтальная прямая
    const pad = (hi - lo) * 0.05;
    u.setScale('y', { min: lo - pad, max: hi + pad });
}


function formatTime(sec) {
    if (!sec) return "—";
    let d = new Date(sec * 1000);
    return `${String(d.getDate()).padStart(2,'0')}.${String(d.getMonth()+1).padStart(2,'0')} ${d.toTimeString().split(' ')[0]}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

// ΔT между двумя курсорами в формате панели шапки: 13м 30с 000мс.
function formatCursorDelta(x1, x2) {
    let dt = Math.abs(x2 - x1);
    let totalSec = Math.floor(dt);
    let ms = Math.floor((dt - totalSec) * 1000);
    let hh = Math.floor(totalSec / 3600);
    let mm = Math.floor((totalSec % 3600) / 60);
    let ss = totalSec % 60;
    let sMM = String(mm).padStart(2, '0'), sSS = String(ss).padStart(2, '0'), sMS = String(ms).padStart(3, '0');
    return hh > 0
        ? `ΔT: ${hh}ч ${sMM}м ${sSS}с ${sMS}мс`
        : `ΔT: ${mm}м ${sSS}с ${sMS}мс`;
}

// Рисует данные курсоров X1/X2/ΔT справа поверх PNG-экспорта,
// как на экране (цвета из CSS-переменных текущей темы).
function drawCursorExport(ctx, width, cursors, lightMode = false) {
    const c = cursors || { x1: null, x2: null };
    const hasX1 = c.x1 != null, hasX2 = c.x2 != null;
    if (!hasX1 && !hasX2) return;
    ctx.save();
    ctx.textBaseline = 'top';
    ctx.textAlign = 'right';
    ctx.font = 'bold 18px sans-serif';
    const pad = 10, x = width - pad, y = pad, lineH = 22;
    const x1Color = lightMode ? '#8A6D00' : (cssVar('--x1') || '#FFD700');
    const x2Color = lightMode ? '#0077A0' : (cssVar('--x2') || '#00E5FF');
    const dtColor = lightMode ? '#1B7F3B' : (cssVar('--dt') || '#00E676');
    let i = 0;
    if (hasX1) {
        ctx.fillStyle = x1Color;
        ctx.fillText(`X1: ${formatTime(c.x1)}`, x, y + i * lineH);
        i++;
    }
    if (hasX2) {
        ctx.fillStyle = x2Color;
        ctx.fillText(`X2: ${formatTime(c.x2)}`, x, y + i * lineH);
        i++;
    }
    if (hasX1 && hasX2) {
        ctx.fillStyle = dtColor;
        ctx.fillText(formatCursorDelta(c.x1, c.x2), x, y + i * lineH);
    }
    ctx.restore();
}

function updateCursorPanel(cursors) {
    const c = cursors || { x1: null, x2: null };
    document.getElementById("lbl-x1").innerText = "X1: " + (c.x1 ? formatTime(c.x1) : "—");
    document.getElementById("lbl-x2").innerText = "X2: " + (c.x2 ? formatTime(c.x2) : "—");
    if (c.x1 && c.x2) {
        let dt = Math.abs(c.x2 - c.x1);
        let totalSec = Math.floor(dt);
        let ms = Math.floor((dt - totalSec) * 1000);
        let hh = Math.floor(totalSec / 3600);
        let mm = Math.floor((totalSec % 3600) / 60);
        let ss = totalSec % 60;
        let sMM = String(mm).padStart(2, '0'), sSS = String(ss).padStart(2, '0'), sMS = String(ms).padStart(3, '0');
        document.getElementById("lbl-dt").innerText = hh > 0
            ? `ΔT: ${hh}ч ${sMM}м ${sSS}с ${sMS}мс` : `ΔT: ${mm}м ${sSS}с ${sMS}мс`;
    } else {
        document.getElementById("lbl-dt").innerText = "ΔT: —";
    }
}

let activeTab = 'charts';
function switchTab(name) {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));
    document.getElementById(`btn-tab-${name}`).classList.add('active');
    document.getElementById(`page-${name}`).classList.add('active');
    activeTab = name;
    if (name === 'charts') {
        refreshHeaderCursors();
        setTimeout(() => { if (mainChart) resizeChart(mainChart, getActiveWindow()); }, 50);
    } else if (name === 'bits') {
        updateCursorPanel(bitsCursors);
        setTimeout(() => {
            if (bitsChart) resizeBits();
            else reloadBits(true);
        }, 50);
    } else if (name === 'io') {
        ioRefreshAll();
    } else if (name === 'db') {
        dbStartPanel();
    } else if (name === 'help') {
        renderHelp();
    }
}

// ---------------------------------------------------------------- сигналы/дерево
async function fetchTags() {
    const list = document.getElementById('sidebar-tags');
    try {
        allTags = await apiGet('/api/tags');
        renderSidebar();
        renderBitsTree();
        if (typeof ioOnTagsChanged === 'function') ioOnTagsChanged();
    } catch (e) {
        list.innerHTML = `<li style="padding:12px; color:var(--error);">Ошибка: ${e.message}</li>`;
    }
}

function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Сворачиваемое дерево: узел-ветка (.tree-fold) прячет свой <ul class="tree-kids">.
// Состояние (какие узлы свёрнуты) хранится в localStorage по id корневого
// списка, поэтому переживает перезагрузку страницы и перерисовку дерева на
// каждом fetchTags(). Ключи стабильны: "C:<модуль>" и "G:<модуль>/<группа>".
const treeFoldCache = {};

function treeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function treeFoldSet(treeId) {
    if (!treeFoldCache[treeId]) {
        let arr = [];
        try { arr = JSON.parse(localStorage.getItem('pda_tree_fold_' + treeId) || '[]'); } catch (e) { arr = []; }
        treeFoldCache[treeId] = new Set(Array.isArray(arr) ? arr : []);
    }
    return treeFoldCache[treeId];
}

function treeSaveFold(root) {
    if (!root || !root.id) return;
    // Пока дерево отфильтровано, узлы развёрнуты принудительно — не портить
    // сохранённое состояние сворота набором ключей от фильтрованного дерева.
    if (root.id === 'sidebar-tags' && treeFilterQuery) return;
    const keys = [...root.querySelectorAll('.tree-fold.folded')].map(el => el.dataset.fold);
    treeFoldCache[root.id] = new Set(keys);
    try { localStorage.setItem('pda_tree_fold_' + root.id, JSON.stringify(keys)); } catch (e) { /* приватный режим - только текущая сессия */ }
}

function treeToggleFold(header) {
    const li = header.parentElement;
    const kids = li && li.querySelector(':scope > ul.tree-kids');
    const collapsed = header.classList.toggle('folded');
    if (kids) kids.style.display = collapsed ? 'none' : '';
    treeSaveFold(header.closest('.tree-list'));
}

///collapse=true — свернуть все узлы дерева, false — развернуть.
function treeFoldAll(treeId, collapse) {
    const root = document.getElementById(treeId);
    if (!root) return;
    for (const el of root.querySelectorAll('.tree-fold')) el.classList.toggle('folded', collapse);
    for (const ul of root.querySelectorAll('ul.tree-kids')) ul.style.display = collapse ? 'none' : '';
    treeSaveFold(root);
}

function buildTreeHtml(tags, leafRenderer, treeId, branchDrag) {
    const byConn = {};
    tags.forEach(t => {
        const c = t.connection || 'Без подключения';
        const g = t.group || 'Общие';
        (byConn[c] = byConn[c] || {});
        (byConn[c][g] = byConn[c][g] || []).push(t);
    });
    const folded = treeId ? treeFoldSet(treeId) : new Set();
    // Ветки draggable только там, где их принимают (дерево Charts).
    const bd = branchDrag ? ' draggable="true" ondragstart="treeBranchDragStart(event)"' : '';
    let html = '';
    Object.keys(byConn).sort().forEach(c => {
        const cKey = `C:${c}`;
        const cFold = folded.has(cKey) ? ' folded' : '';
        const cIds = branchDrag ? ` data-ids="${Object.values(byConn[c]).flatMap(list => list.map(t => t.id)).join(',')}"` : '';
        html += `<li class="tree-fold-node"><div class="tree-branch tree-fold${cFold}"${cIds}${bd} data-fold="${treeAttr(cKey)}"
            onclick="treeToggleFold(this)"${branchDrag ? ' title="Перетащите на график, чтобы добавить все сигналы модуля"' : ''}><span class="tree-caret"></span>🔌 ${escHtml(c)}</div>
            <ul class="tree-kids"${cFold ? ' style="display:none"' : ''}>`;
        Object.keys(byConn[c]).sort().forEach(g => {
            const list = byConn[c][g];
            const gKey = `G:${c}/${g}`;
            const gFold = folded.has(gKey) ? ' folded' : '';
            const gIds = branchDrag ? ` data-ids="${list.map(t => t.id).join(',')}"` : '';
            html += `<li class="tree-fold-node"><div class="tree-branch tree-fold${gFold}"${gIds}${bd} data-fold="${treeAttr(gKey)}"
                onclick="treeToggleFold(this)"${branchDrag ? ' title="Перетащите на график, чтобы добавить все сигналы группы"' : ''}><span class="tree-caret"></span>📁 ${escHtml(g)}
                <span class="tree-count">(${list.length})</span></div>
                <ul class="tree-kids"${gFold ? ' style="display:none"' : ''}>${list.map(leafRenderer).join('')}</ul></li>`;
        });
        html += `</ul></li>`;
    });
    return html;
}

// Быстрый фильтр дерева Charts: подстрока по имени сигнала, группе или модулю.
// Значение живёт в поле #tree-filter, поэтому переживает перерисовку дерева на
// каждом fetchTags(). Пустая строка — дерево без фильтра, со своими своротами.
let treeFilterQuery = '';

function treeFilterChanged() {
    const box = document.getElementById('tree-filter');
    treeFilterQuery = ((box && box.value) || '').trim().toLowerCase();
    renderSidebar();
}

// Совпадение по любому из полей: группа/модуль тянут за собой все свои сигналы.
function treeTagMatches(t, q) {
    return `${t.name || ''} ${t.group || 'Общие'} ${t.connection || 'Без подключения'}`
        .toLowerCase().includes(q);
}

function renderSidebar() {
    const list = document.getElementById('sidebar-tags');
    if (!allTags.length) { list.innerHTML = `<li class="tree-empty">Нет сигналов в базе</li>`; return; }
    const q = treeFilterQuery;
    const tags = q ? allTags.filter(t => treeTagMatches(t, q)) : allTags;
    if (!tags.length) {
        list.innerHTML = `<li class="tree-empty">Ничего не найдено по «${escHtml(q)}»</li>`;
        treeOrderIds = [];
        return;
    }
    // Во время фильтрации дерево разворачиваем принудительно: иначе совпадения
    // останутся внутри свёрнутых веток. Для этого не передаём treeId —
    // buildTreeHtml не применит сохранённый набор свёрнутых узлов.
    list.innerHTML = buildTreeHtml(tags, t => `
        <li><div class="tree-leaf" data-tid="${t.id}" draggable="true"
            ondragstart="treeLeafDragStart(event, ${t.id})" onclick="treeLeafClick(event, ${t.id})">
            ${escHtml(t.name)} [${escHtml(t.data_type || '')}]${t.unit ? ` <span style="color:var(--text-faint); font-size:11px;">${escHtml(t.unit)}</span>` : ''}
        </div></li>`, q ? null : 'sidebar-tags', true);
    // Порядок листьев в DOM = порядок диапазонов Shift.
    treeOrderIds = [...list.querySelectorAll('.tree-leaf[data-tid]')].map(el => Number(el.dataset.tid));
    treeApplySel();
}

// ----------------------------------------------------------------- выделение дерева
// Сигналы добавляются на график ТОЛЬКО перетаскиванием. Одиночный клик —
// выделение одного узла, Ctrl — добавить/убрать, Shift — диапазон. Перетащить
// можно как выделенные листья (тянем любой из них), так и всю ветку (группу
// или модуль): она несёт все свои сигналы, даже свёрнутые.
let treeSelIds = new Set();
let treeAnchorId = null;
let treeOrderIds = [];

function treeApplySel() {
    for (const el of document.querySelectorAll('#sidebar-tags .tree-leaf[data-tid]')) {
        el.classList.toggle('selected', treeSelIds.has(Number(el.dataset.tid)));
    }
}

function treeLeafClick(ev, tagId) {
    if (ev.shiftKey && treeAnchorId != null) {
        const a = treeOrderIds.indexOf(treeAnchorId), b = treeOrderIds.indexOf(tagId);
        if (a >= 0 && b >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) treeSelIds.add(treeOrderIds[i]);
    } else if (ev.ctrlKey || ev.metaKey) {
        if (treeSelIds.has(tagId)) treeSelIds.delete(tagId); else { treeSelIds.add(tagId); treeAnchorId = tagId; }
    } else if (!treeSelIds.has(tagId)) {
        // Клик по уже выделенному не сбрасывает группу — иначе нельзя её перетащить.
        treeSelIds = new Set([tagId]);
        treeAnchorId = tagId;
    }
    treeApplySel();
}

function treeLeafDragStart(ev, tagId) {
    const ids = treeSelIds.has(tagId) ? [...treeSelIds] : [tagId];
    ev.dataTransfer.effectAllowed = 'copy';
    ev.dataTransfer.setData('text/plain', ids.join(','));
}

function treeBranchDragStart(ev) {
    const el = ev.currentTarget;
    ev.dataTransfer.effectAllowed = 'copy';
    ev.dataTransfer.setData('text/plain', el.dataset.ids || '');
}

const BIT_TYPES = new Set(['BYTE', 'INT16', 'UINT16']);
let bitsSelectedId = null;

function renderBitsTree() {
    const root = document.getElementById('bits-tree');
    const tags = allTags.filter(t => BIT_TYPES.has((t.data_type || '').toUpperCase()));
    if (!tags.length) { root.innerHTML = `<li class="tree-empty">Нет сигналов типа BYTE/INT16/UINT16</li>`; bitsSelectedId = null; return; }
    root.innerHTML = buildTreeHtml(tags, t => {
        const sel = t.id === bitsSelectedId ? ' selected' : '';
        return `<li><div id="bits-node-${t.id}" class="tree-leaf${sel}" onclick="selectBitsTag(${t.id})">` +
               `${escHtml(t.name)} [${escHtml(t.data_type)}]</div></li>`;
    }, 'bits-tree');
    if (!bitsSelectedId || !document.getElementById(`bits-node-${bitsSelectedId}`)) {
        selectBitsTag(tags[0].id);
    }
}

function selectBitsTag(tagId) {
    const prev = document.querySelector('#bits-tree .tree-leaf.selected');
    if (prev) prev.classList.remove('selected');
    const node = document.getElementById(`bits-node-${tagId}`);
    if (node) node.classList.add('selected');
    bitsSelectedId = tagId;
    const t = allTags.find(x => x.id === tagId);
    document.getElementById('bits-current').innerText = `Регистр: ${t ? `${t.name} (${t.data_type})` : '—'}`;
    updateBitsSwapButton();
    reloadBits(true);
}

// ---------------------------------------------------------------- CHARTS
function getChartsUrl(tagId) {
    if (document.getElementById('charts-mode').value === 'Live') {
        return `/api/points/${tagId}?span=${encodeURIComponent(document.getElementById('charts-span').value)}`;
    }
    // Окно, выбранное на мини-обзоре, передаём точными границами t0/t1 —
    // иначе оно округлялось бы до ближайшей «Длительности» из списка.
    if (archWindow) {
        return `/api/archive/${tagId}?t0=${archWindow.t0.toFixed(3)}&t1=${archWindow.t1.toFixed(3)}`;
    }
    const start = document.getElementById('charts-arch-start').value;
    const dur = document.getElementById('charts-arch-dur').value;
    return `/api/archive/${tagId}?start=${encodeURIComponent(start)}&duration=${encodeURIComponent(dur)}`;
}

/// URL batch-эндпоинта для всех тегов окна одновременно.
function getSeriesUrl(tags) {
    const mode = document.getElementById('charts-mode').value;
    const tagStr = tags.map(t => t.tag.id).join(',');
    if (mode === 'Live') {
        return `/api/series?tags=${encodeURIComponent(tagStr)}&span=${encodeURIComponent(document.getElementById('charts-span').value)}`;
    }
    if (archWindow) {
        return `/api/series?tags=${encodeURIComponent(tagStr)}&t0=${archWindow.t0.toFixed(3)}&t1=${archWindow.t1.toFixed(3)}`;
    }
    const start = document.getElementById('charts-arch-start').value;
    const dur = document.getElementById('charts-arch-dur').value;
    return `/api/series?tags=${encodeURIComponent(tagStr)}&start=${encodeURIComponent(start)}&duration=${encodeURIComponent(dur)}`;
}

/// Подгружает данные для нового видимого диапазона после зума/пана.
/// tMin/tMax — epoch-секунды (float), как их хранит uPlot при scale.time=true.
/// Сервер принимает их напрямую через t0/t1, минуя текстовые span/ISO-форматы.
/// Запрос всегда с запасом (маржа = один видимый интервал с каждой стороны):
/// следующие шаги колеса уже покрыты данными, поэтому край графика при зуме
/// «в минус» не пустует до окончания цикла загрузки.
/// Возвращает true, если данные обновлены.
async function reloadWindowRange(win, tMin, tMax) {
    if (!win.signals.length || !(tMax > tMin)) return false;
    const margin = Math.max(tMax - tMin, 60);
    const q0 = tMin - margin, q1 = tMax + margin;
    const tagStr = win.signals.map(s => s.tag.id).join(',');
    const url = `/api/series?tags=${encodeURIComponent(tagStr)}&t0=${q0.toFixed(3)}&t1=${q1.toFixed(3)}`;
    let resp;
    try { resp = await apiGet(url); }
    catch (e) { return false; }
    if (!resp.series || !resp.series.length) return false;
    const byTag = new Map();
    for (const s of resp.series) byTag.set(s.tag_id, s);
    for (const sig of win.signals) {
        const s = byTag.get(sig.tag.id);
        if (!s) continue;
        // Покрытием считаем ЗАПРОШЕННОЕ окно, даже если точек в нём нет:
        // на краю базы это защищает от повторных запросов на каждый тик колеса.
        sig.t_start = q0; sig.t_end = q1;
        if (s.times && s.times.length > 0) Object.assign(sig, { times: s.times, values: s.values });
    }
    // Полностью пустой ответ: покрытие запомнили (край базы больше не спамует
    // запросами), но сетку и loadedSpan НЕ трогаем — они отвечают за старые
    // данные, перерисовки нет.
    if (!resp.series.some(s => s.times && s.times.length > 0)) return false;
    // Помечаем, под какое ВИДИМОЕ окно посчитана сетка ответа (маржа шире, но
    // её бакет крупнее). Reload на зуме in сравнивает с этим: перезапрос,
    // только когда окно сузилось вдвое — то есть разрешение реально вырастет.
    win.loadedSpan = tMax - tMin;
    return true;
}

/// Интервал, который реально покрыт данными сигнала (для решения
/// «нужна ли догрузка»: видимое окно внутри покрытия — запрос не идёт).
function coveredRange(win) {
    const sig = win.signals[0];
    if (!sig || sig.t_start == null || sig.t_end == null) return null;
    return [sig.t_start, sig.t_end];
}

/// При зуме in видимое окно всегда ЛЕЖИТ внутри загруженного, поэтому проверка
/// «внутри покрытия» не выпускала запрос — и разрешение оставалось сеткой
/// исходного (самого широкого) окна: короткие импульсы исчезали и в архиве,
/// и в live. Догружаем, когда окно сузилось хотя бы в RELOAD_ZOOMIN раз:
/// сервер пересчитает bucket_ms под новый span и отдаст сетку мельче.
const RELOAD_ZOOMIN = 2;

function needReload(w, vm, vx) {
    const cov = coveredRange(w);
    if (!cov || vm < cov[0] || vx > cov[1]) return true;      // край за данными
    const loaded = w.loadedSpan;
    return !!loaded && (vx - vm) * RELOAD_ZOOMIN < loaded;     // зум in finer
}

/// Троттлинг догрузки при зуме: ЧИСТый debounce («ждём паузу 200 мс») не
/// стрелял запросами во время непрерывного вращения колеса — края долго
/// оставались пустыми, а при быстром скролле не появлялись вовсе. Теперь
/// первый запрос серии уходит СРАЗУ, дальнейшие — не чаще одного на
/// ZOOM_RELOAD_MIN_MS, и trailing-таймер догружает финальный интервал
/// после последнего события.
const ZOOM_RELOAD_MIN_MS = 150;

function scheduleZoomReload(w) {
    const st = w.zoomReload || (w.zoomReload = { last: 0, timer: 0, seq: 0 });
    const wait = ZOOM_RELOAD_MIN_MS - (Date.now() - st.last);
    if (wait <= 0) {
        st.last = Date.now();
        doZoomReload(w, st);
    } else {
        clearTimeout(st.timer);
        st.timer = setTimeout(() => {
            st.last = Date.now();
            doZoomReload(w, st);
        }, wait);
    }
}

function doZoomReload(w, st) {
    const u = w.chart;
    if (!u || !w.signals.length) return;
    const seq = ++st.seq;
    // Границы уже применены: хук setScale вызывается ПОСЛЕ обновления
    // sc.min/sc.max в setScales(uPlot 1.6).
    const vm = u.scales.x.min, vx = u.scales.x.max;
    if (!(vx > vm)) return;
    reloadWindowRange(w, vm, vx).then(updated => {
        if (!updated || st.seq !== seq || w.chart !== u) return;
        applySeriesData(w, u);
    });
}

function getActiveWindow() {
    return chartWindows.find(w => w.id === activeWindowId) || chartWindows[0];
}

function addChartWindow() {
    const id = Date.now() + Math.random();
    const box = document.createElement('div');
    box.className = 'chart-window';
    box.dataset.windowId = id;
    box.innerHTML = `<button class="window-close" onclick="removeChartWindow(${id}); event.stopPropagation();">×</button>` +
        `<div class="chart-box"><div class="chart-legend" style="display:none;"></div></div>` +
        `<div class="resize-handle" title="Потяните за нижний край, чтобы изменить высоту окна"></div>`;
    box.addEventListener('click', () => selectChartWindow(id));
    box.addEventListener('dragover', event => { event.preventDefault(); box.classList.add('drop-target'); });
    box.addEventListener('dragleave', () => box.classList.remove('drop-target'));
    box.addEventListener('drop', event => {
        event.preventDefault(); box.classList.remove('drop-target'); selectChartWindow(id);
        // Данные drag: CSV id (несколько сигналов, вся группа/модуль).
        const ids = (event.dataTransfer.getData('text/plain') || '').split(',')
            .map(s => Number(s)).filter(n => Number.isFinite(n) && n > 0);
        if (ids.length) addSignals(ids);
    });
    attachResizeHandle(box);
    const win = { id, signals: [], chart: null, zoomed: false, cursors: makeCursors(), notes: [] };
    // ResizeObserver (аналог live-ресайза Qt-виджета): uPlot перерисовывается
    // при любой смене размеров контейнера — ручка ресайза, сворачивание панелей, окно браузера.
    const ro = new ResizeObserver(() => resizeChart(win.chart, win));
    ro.observe(box.querySelector('.chart-box'));
    win.resizeObserver = ro;
    document.getElementById('chart-windows').appendChild(box);
    chartWindows.push(win);
    selectChartWindow(id);
}

// Ресайз окна графика за нижнюю ручку: min-height 260px как в ChartWidget (chart_widget.py).
function attachResizeHandle(winBox) {
    const handle = winBox.querySelector('.resize-handle');
    handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const startY = e.clientY;
        const startH = winBox.offsetHeight;
        winBox.classList.add('resizing');
        const onMove = (ev) => {
            winBox.style.height = `${Math.max(260, startH + (ev.clientY - startY))}px`;
        };
        const onUp = () => {
            winBox.classList.remove('resizing');
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    });
}

function selectChartWindow(id) {
    activeWindowId = id;
    document.querySelectorAll('.chart-window').forEach(box => box.classList.toggle('active', Number(box.dataset.windowId) === id));
    // Курсоры у каждого окна свои — в шапке показываем значения активного окна.
    if (activeTab === 'charts') refreshHeaderCursors();
}

function removeChartWindow(id) {
    if (chartWindows.length <= 1) return;
    const index = chartWindows.findIndex(w => w.id === id);
    if (index < 0) return;
    chartWindows[index].chart?.destroy();
    chartWindows[index].resizeObserver?.disconnect();
    document.querySelector(`.chart-window[data-window-id="${id}"]`)?.remove();
    chartWindows.splice(index, 1);
    if (activeWindowId === id) selectChartWindow(chartWindows[Math.max(0, index - 1)].id);
}

/// Пакетное добавление сигналов на график активного окна: один batch-запрос
/// на все новые теги (тот же /api/series, что и live-тик). Дубликаты пропускаем.
/// Пустые серии НЕ пропускаем — добавляем их с пустым массивом (как в старой
/// версии addSignal), чтобы пользователь видел, что сигнал принят, но данных
/// в выбранном окне нет (в отличие от silent-continue).
async function addSignals(tagIds) {
    const win = getActiveWindow();
    if (!win) return;
    const fresh = [];
    for (const id of tagIds) {
        const tag = allTags.find(t => t.id === id);
        if (!tag) continue;
        if (win.signals.some(s => s.tag.id === id)) continue;
        if (!fresh.some(t => t.id === id)) fresh.push(tag);
    }
    if (!fresh.length) return;
    try {
        const resp = await apiGet(getSeriesUrl(fresh.map(tag => ({ tag }))));
        const byTag = new Map();
        for (const s of (resp.series || [])) byTag.set(s.tag_id, s);
        let added = 0, empty = 0;
        for (const tag of fresh) {
            const s = byTag.get(tag.id);
            const times = (s && s.times && s.times.length > 0) ? s.times : [];
            const values = (s && s.values && s.values.length > 0) ? s.values : [];
            win.signals.push({ tag, times, values, t_start: resp.t_start, t_end: resp.t_end });
            if (times.length) added++; else empty++;
        }
        if (!added && !empty) return;
        if (win.fullT0 == null || resp.t_start < win.fullT0) win.fullT0 = resp.t_start;
        if (win.fullT1 == null || resp.t_end > win.fullT1) win.fullT1 = resp.t_end;
        win.zoomed = false;   // новый состав — вписываем весь интервал
        rebuildChartWindow(win, true);
        if (document.getElementById('charts-mode').value === 'Archive') loadArchOverview();
        // Видимая обратная связь: сколько добавлено и сколько без данных.
        const msg = `Добавлено: ${added}` + (empty ? ` (нет данных: ${empty})` : '');
        chartsStatusLine(msg, added === 0);
    } catch (e) { console.warn('charts load', e); chartsStatusLine('Ошибка добавления: ' + e.message, true); }
}

// ------------------------------------------------------------------ статус drop
let chartsStatusTimer = null;

/// Строка состояния в тулбаре окон Charts. Без неё «перетащил, а на графике
/// ничего» неотличимо от поломки: при пустом окне архива/Live сигнал
/// добавляется, но линия пустая — об этом и пишет сообщение.
function chartsStatusLine(msg, isErr) {
    const el = document.getElementById('charts-status');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    clearTimeout(chartsStatusTimer);
    chartsStatusTimer = setTimeout(() => { el.textContent = ''; }, 8000);
}

/// CSV id из dataTransfer: "5" или "1,2,3" (лист, группа, модуль).
function parseDragIds(txt) {
    return String(txt || '').split(',').map(s => Number(s.trim()))
        .filter(n => Number.isFinite(n) && n > 0);
}

/// Drop на всю область графиков: промах мимо рамки окна (тулбар, мини-обзор
/// архива, промежутки между окнами) не должен выглядеть как «не тащится» —
/// сигналы уходят в активное окно. Обработчик конкретного окна делает
/// stopPropagation, поэтому двойного добавления нет.
function bindChartAreaDrop() {
    const area = document.querySelector('.chart-area');
    if (!area) return;
    area.addEventListener('dragover', e => { e.preventDefault(); area.classList.add('drop-target'); });
    area.addEventListener('dragleave', e => { if (!area.contains(e.relatedTarget)) area.classList.remove('drop-target'); });
    area.addEventListener('drop', e => {
        e.preventDefault();
        area.classList.remove('drop-target');
        const ids = parseDragIds(e.dataTransfer.getData('text/plain'));
        if (ids.length) addSignals(ids);
    });
}

function addSignal(tagId) { addSignals([tagId]); }

function removeSignal(tagId, winId) {
    const win = winId != null ? chartWindows.find(w => w.id === winId) : getActiveWindow();
    if (!win) return;
    win.signals = win.signals.filter(s => s.tag.id !== tagId);
    rebuildChartWindow(win);
}

function clearCharts() {
    const win = getActiveWindow();
    if (!win) return;
    win.signals = [];
    rebuildChartWindow(win);
}

// ---------------------------------------------------------- состав Charts
/// Хранилище наборов Charts — НА СЕРВЕРЕ, в файле pda_charts_presets.json
/// рядом с db_config.json: общее для всех клиентов и независимое от origin
/// (desktop поднимает сервер на эфемерном порту, localStorage бы не пережил
/// перезапуск). Но это хранилище ИМЕНОВАННЫХ наборов — текущий состав нигде
/// не автозаписывается: при открытии и обновлении страница вкладка пустая,
/// каждый клиент работает со своим составом и не мешает другим.
/// «💾 Сохранить набор» / «📂 Загрузить набор» — общие наборы на всех.

let chartSetsCache = [];     // последний список наборов (кнопка «📂 Загрузить набор»)

function chartState() {
    return {
        windows: chartWindows.map(w => ({
            signals: w.signals.map(s => s.tag.id),
            height: (() => {
                const root = document.querySelector(`.chart-window[data-window-id="${w.id}"]`);
                return root ? root.offsetHeight : 0;
            })(),
        })),
        active: Math.max(0, chartWindows.findIndex(w => w.id === activeWindowId)),
    };
}

/// Применяет состав {windows, active}: досоздаёт окна, разложит сигналы,
/// вернёт активное окно. Пустой/битый состав — молча ничего не делаем.
async function applyChartPreset(data) {
    const windows = data && Array.isArray(data.windows) ? data.windows : [];
    if (!windows.length) return false;
    for (let i = 0; i < windows.length; i++) {
        if (i >= chartWindows.length) addChartWindow();
        // addSignals работает с активным окном — переключаемся перед добавлением
        selectChartWindow(chartWindows[i].id);
        const entry = windows[i];
        const ids = Array.isArray(entry)
            ? entry
            : (entry && entry.signals) || [];
        const cleanIds = ids.map(Number).filter(n => Number.isFinite(n) && n > 0);
        // Удалённые из конфигурации теги пропустит сам addSignals (их нет в allTags)
        if (cleanIds.length) {
            try { await addSignals(cleanIds); } catch (e) { console.warn('chart preset apply', e); }
        }
        // Применяем сохранённую высоту окна (если набор хранит объект {signals, height})
        if (entry && !Array.isArray(entry) && entry.height) {
            const root = document.querySelector(`.chart-window[data-window-id="${chartWindows[i].id}"]`);
            if (root) root.style.height = `${Math.max(260, entry.height)}px`;
        }
    }
    const back = chartWindows[data.active] || chartWindows[0];
    if (back) selectChartWindow(back.id);
    return true;
}

/// При открытии вкладки ничего не восстанавливаем (пустой состав по умолчанию)
/// — только чистим ключи старых версий: автосостав living в localStorage
/// (pda_charts_v1) и на сервере (last).
function resetLegacyChartState() {
    try { localStorage.removeItem('pda_charts_v1'); } catch (e) {}
}

// ------------------------------------------------------------- кнопки наборов
/// «💾 Сохранить набор» — спрашивает имя и пишет именованный набор.
function saveChartPresetDialog() {
    const total = chartWindows.reduce((n, w) => n + w.signals.length, 0);
    if (!total) return chartsStatusLine('Нечего сохранять: окна графиков пусты', true);
    const def = chartSetsCache.length ? `Набор ${chartSetsCache.length + 1}` : 'Набор 1';
    openModal(`<h3>Сохранить набор сигналов</h3>
        <div class="modal-form-row"><label>Имя набора:</label>
            <input id="cp-name" type="text" value="${treeAttr(def)}"></div>
        <div class="modal-form-row"><label>Состав:</label><span>${chartWindows.length} окон, ${total} сигналов</span></div>
        <div class="modal-btns"><button class="btn-del" onclick="closeModal()">Отмена</button>
        <button class="btn-action" onclick="saveChartPreset()">Сохранить</button></div>`,
        box => {
            const inp = box.querySelector('#cp-name');
            inp.focus();
            inp.select();
            inp.addEventListener('keydown', e => { if (e.key === 'Enter') saveChartPreset(); });
        });
}

async function saveChartPreset() {
    const inp = document.getElementById('cp-name');
    const name = inp ? inp.value.trim() : '';
    if (!name) return chartsStatusLine('Введите имя набора', true);
    try {
        await apiPost('/api/charts/presets/save', Object.assign({ name }, chartState()));
        setActiveSetName(name);   // набор сохранён — он теперь активен для заметок
        closeModal();
        chartsStatusLine(`Набор «${name}» сохранён`);
    } catch (e) { chartsStatusLine('Ошибка сохранения набора: ' + e.message, true); }
}

/// «📂 Загрузить набор» — список сохранённых наборов (свежий, с сервера).
async function loadChartPresetDialog() {
    try {
        const resp = await apiGet('/api/charts/presets');
        chartSetsCache = (resp && resp.sets) || [];
    } catch (e) { return chartsStatusLine('Не удалось прочитать наборы: ' + e.message, true); }
    if (!chartSetsCache.length)
        return chartsStatusLine('Наборов нет. Сохраните текущий состав: «💾 Сохранить набор»', true);
    const rows = chartSetsCache.map((s, i) => {
        const when = s.saved_at ? new Date(s.saved_at).toLocaleString('ru-RU') : '';
        return `<div class="modal-form-row"><label title="${treeAttr(s.saved_at || '')}">${escHtml(s.name)}</label>
            <span>${s.signals} сигн.</span><span>${when}</span>
            <button class="btn-action" onclick="applyChartSet(${i})">Загрузить</button>
            <button class="btn-del" onclick="deleteChartSet(${i})" title="Удалить набор">✕</button></div>`;
    }).join('');
    openModal(`<h3>Загрузить набор сигналов</h3>${rows}
        <div class="modal-btns"><button class="btn-action" onclick="closeModal()">Закрыть</button></div>`);
}

/// Набор заменяет текущий состав: лишние окна закрываем, оставшееся чистим.
async function applyChartSet(i) {
    const set = chartSetsCache[i];
    if (!set) return;
    closeModal();
    while (chartWindows.length > 1) removeChartWindow(chartWindows[chartWindows.length - 1].id);
    clearCharts();
    const ok = await applyChartPreset(set);
    // Набор стал активным — под ним можно вести заметки; подгружаем его заметки.
    setActiveSetName(set.name);
    await loadSetNotes(set.name);
    chartsStatusLine(ok ? `Загружен набор «${set.name}»` : `Набор «${set.name}» пуст`, !ok);
}

/// Чистит заметки всех окон и загружает их для набора name, раскладывая по
/// окнам согласно полю win каждой заметки.
async function loadSetNotes(name) {
    chartWindows.forEach(w => { w.notes = []; });
    if (!name) { chartWindows.forEach(w => w.chart?.redraw(false)); return; }
    let resp;
    try { resp = await apiGet('/api/charts/notes?set=' + encodeURIComponent(name)); }
    catch (e) { chartsStatusLine('Не удалось загрузить заметки: ' + e.message, true); return; }
    for (const n of (resp && resp.notes) || []) {
        const w = chartWindows[n.win || 0];
        if (w) (w.notes || (w.notes = [])).push(n);
    }
    chartWindows.forEach(w => w.chart?.redraw(false));
}

async function deleteChartSet(i) {
    const set = chartSetsCache[i];
    if (!set) return;
    if (!(await confirmBox(`Удалить набор «${set.name}»?`, { yes: 'Удалить', no: 'Отмена' }))) return;
    try {
        await apiPost('/api/charts/presets/delete', { name: set.name });
        // Удаляли активный набор — снимаем привязку заметок, иначе кнопка
        // «Заметка» писала бы в несуществующий набор.
        if (activeSetName === set.name) setActiveSetName(null);
        await loadChartPresetDialog(); // список перечитан и снова открыт
    } catch (e) { chartsStatusLine('Ошибка удаления набора: ' + e.message, true); }
}

// --------------------------------------------------------------- заметки: диалоги
//
// Заметки принадлежат активному набору (activeSetName) и окну по его индексу в
// chartWindows. Диалоги используют общий openModal; после записи на сервер
// заметка добавляется/обновляется в win.notes и график перерисовывается.

/// Запоминаем активный набор — он и есть ключ для заметок. Ставится только при
/// загрузке/сохранении набора в ЭТОЙ сессии: после F5 состав пустой, и вешать
/// заметки на набор, которого нет на экране, нельзя.
function setActiveSetName(name) {
    activeSetName = name;
    if (!name && chartsNoteMode) { chartsNoteMode = false; updateNoteModeButton(); }
}

function fmtNoteDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('ru-RU');
}

function openNoteCreateDialog(win, x, y) {
    const when = fmtNoteDate(new Date().toISOString());
    openModal(`<h3>Новая заметка</h3>
        <div class="note-meta">Время: ${escHtml(formatTime(x))} · ${escHtml(when)}</div>
        <div class="modal-form-row"><textarea id="note-text" rows="4" placeholder="Текст заметки…" maxlength="1000"></textarea></div>
        <div class="modal-btns"><button class="btn-del" onclick="closeModal()">Отмена</button>
        <button class="btn-action" id="note-add-btn">Добавить</button></div>`,
        box => {
            const ta = box.querySelector('#note-text');
            ta.focus();
            const submit = () => submitNoteCreate(win, x, y);
            box.querySelector('#note-add-btn').addEventListener('click', submit);
            ta.addEventListener('keydown', e => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit();
            });
        });
}

async function submitNoteCreate(win, x, y) {
    const ta = document.getElementById('note-text');
    const text = ta ? ta.value.trim() : '';
    if (!text) { if (ta) ta.focus(); return; }
    const btn = document.getElementById('note-add-btn');
    if (btn) btn.disabled = true;
    try {
        const note = await apiPost('/api/charts/notes',
            { set: activeSetName, text, x, y, win: chartWindows.indexOf(win) });
        (win.notes || (win.notes = [])).push(note);
        closeModal();
        win.chart?.redraw(false);
        chartsStatusLine('Заметка добавлена');
    } catch (e) {
        if (btn) btn.disabled = false;
        chartsStatusLine('Ошибка добавления заметки: ' + e.message, true);
    }
}

function openNoteEditDialog(win, note) {
    const when = fmtNoteDate(note.created);
    openModal(`<h3>Заметка</h3>
        <div class="note-meta">Время: ${escHtml(formatTime(note.x))}${when ? ' · ' + escHtml(when) : ''}</div>
        <div class="modal-form-row"><textarea id="note-text" rows="4" maxlength="1000">${escHtml(note.text)}</textarea></div>
        <div class="modal-btns"><button class="btn-del" id="note-del-btn">Удалить</button>
        <button class="btn-plain" onclick="closeModal()">Отмена</button>
        <button class="btn-action" id="note-save-btn">Сохранить</button></div>`,
        box => {
            box.querySelector('#note-text').focus();
            box.querySelector('#note-save-btn').addEventListener('click', () => submitNoteEdit(win, note));
            box.querySelector('#note-del-btn').addEventListener('click', () => submitNoteDelete(win, note));
        });
}

async function submitNoteEdit(win, note) {
    const ta = document.getElementById('note-text');
    const text = ta ? ta.value.trim() : '';
    if (!text) { if (ta) ta.focus(); return; }
    try {
        await apiPost('/api/charts/notes/update', { set: activeSetName, id: note.id, text });
        note.text = text;
        closeModal();
        win.chart?.redraw(false);
        chartsStatusLine('Заметка обновлена');
    } catch (e) { chartsStatusLine('Ошибка сохранения заметки: ' + e.message, true); }
}

async function submitNoteDelete(win, note) {
    if (!(await confirmBox('Удалить заметку?', { yes: 'Удалить', no: 'Отмена' }))) return;
    try {
        await apiPost('/api/charts/notes/delete', { set: activeSetName, id: note.id });
        const arr = win.notes || [];
        const i = arr.indexOf(note);
        if (i >= 0) arr.splice(i, 1);
        closeModal();
        win.chart?.redraw(false);
        chartsStatusLine('Заметка удалена');
    } catch (e) { chartsStatusLine('Ошибка удаления заметки: ' + e.message, true); }
}

function fmtHoverValue(v) {
    if (v === null || v === undefined || isNaN(v)) return '';
    if (Math.abs(v) >= 1 && Math.abs(v - Math.round(v)) < 1e-6) return String(Math.round(v));
    return String(parseFloat(v.toFixed(3)));
}

function stepValueAt(times, values, t) {
    if (!times || !times.length || t < times[0]) return null;
    let lo = 0, hi = times.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] <= t) lo = m + 1; else hi = m; }
    const idx = lo - 1;
    return idx >= 0 ? values[idx] : null;
}

function bindLegendValues(win, chart) {
    const over = chart && chart.over;
    if (!over) return;
    const clear = () => win.signals.forEach((s, i) => {
        const el = win.legendVals && win.legendVals[i];
        if (el) el.textContent = '';
    });
    over.addEventListener('mousemove', (e) => {
        const rect = over.getBoundingClientRect();
        const left = e.clientX - rect.left;
        if (left < 0 || left > rect.width) { clear(); return; }
        const t = chart.posToVal(left, "x");
        win.signals.forEach((s, i) => {
            const el = win.legendVals && win.legendVals[i];
            if (el) el.textContent = fmtHoverValue(stepValueAt(s.times, s.values, t));
        });
    });
    over.addEventListener('mouseleave', clear);
}

function renderLegend(win, legend) {
    legend.innerHTML = win.signals.map((s, idx) => {
        const color = COLORS[idx % COLORS.length];
        return `<div class="legend-row" onmouseenter="legendHover(${win.id},${idx},true)" onmouseleave="legendHover(${win.id},${idx},false)"><span class="legend-line" style="background-color:${color};"></span><span class="legend-name" style="color:${color};">${escHtml(s.tag.name)}</span><span class="legend-val" data-idx="${idx}" style="color:${color};"></span><button class="legend-del" onclick="removeSignal(${s.tag.id}, ${win.id}); event.stopPropagation();">×</button></div>`;
    }).join('');
    win.legendVals = Array.from(legend.querySelectorAll('.legend-val'));
    legend.style.display = win.signals.length ? 'flex' : 'none';
}

/// Наведение на строку легенды — линия сигнала на графике в 2 раза толще.
function legendHover(winId, idx, enter) {
    const win = chartWindows.find(w => w.id === winId);
    if (!win || !win.chart) return;
    // uPlot: series[0] = time axis, сигналы начиная с 1.
    const si = idx + 1;
    if (!win.chart.series[si]) return;
    win.chart.series[si].width = enter ? 4 : 2;
    win.chart.redraw(false);
}

/// Live-тик при пользовательском зуме: окно НЕ сбрасывается, но данные в нём
/// должны продолжать прирастать. Раньше зумированное окно просто пропускалось
/// (continue) — и после прокрутки колесом график замирал: новые точки в БД
/// появлялись, а на экране не рисовались.
/// Здесь: догружаем видимый интервал и, если его правый край «живой» (рядом с
/// текущим моментом), сдвигаем окно вправо, сохраняя ширину, — график следует
/// за последними значениями, как до зума.
const LIVE_FOLLOW_MAX_S = 5;

function liveWindowFollows(vx, nowSec) {
    // Допуск не зависит от ширины окна: live-тик ходит раз в 1 с, плюс запас на
    // задержку ответа. Оттянутое хотя бы на LIVE_FOLLOW_MAX_S в прошлое окно
    // считается смотровым и остаётся на месте.
    return nowSec - vx <= LIVE_FOLLOW_MAX_S;
}

async function refreshZoomedLiveWindow(win) {
    const u = win.chart;
    if (!u || !win.signals.length) return;
    const vm = u.scales.x.min, vx = u.scales.x.max;
    if (!(vx > vm)) return;
    const width = vx - vm;
    const nowSec = Date.now() / 1000;
    const follow = liveWindowFollows(vx, nowSec);
    // Окно смотрит в прошлое и целиком лежит в загруженном покрытии: новых
    // точек туда уже не попадёт — запрос не нужен, иначе live-тик спамит сервер.
    if (!follow && !needReload(win, vm, vx)) return;

    const updated = await reloadWindowRange(win, vm, vx);
    if (win.chart !== u) return;
    if (!updated) return;

    // setData(..., false) — обновляем массивы, масштаб остаётся пользовательский
    applySeriesData(win, u);

    // «Живое» окно едет за текущим моментом: сдвиг на ту же ширину.
    // После reloadWindowRange новое окно гарантированно внутри покрытия,
    // поэтому хук setScale встречным запросом не отвечает.
    if (follow) u.setScale('x', { min: nowSec - width, max: nowSec });
}

async function reloadCharts(forceFit = false, skipOverview = false) {
    const isArchive = document.getElementById('charts-mode').value === 'Archive';
    const emptySignals = [];
    for (const win of chartWindows) {
        if (forceFit) win.zoomed = false;
        // Live-тик не должен «затоптать» пользовательский зум (масштаб остаётся),
        // но и не обязан замораживать окно: в Live зумированное окно догружается
        // и едет за текущим моментом (refreshZoomedLiveWindow). В Archive окно
        // статично — там действительно пропускаем.
        if (!forceFit && win.zoomed) {
            if (isArchive) continue;  // архив статичен — не обновляем
            await refreshZoomedLiveWindow(win);
            continue;
        }
        // Batch-запрос на окно: сервер решает о прореживании ОДИН РАЗ и
        // возвращает выровненные серии. Иначе uPlot построит все сигналы по
        // оси X первого тега, и значения второго уедут при разном числе точек.
        if (win.signals.length > 0) {
            try {
                const resp = await apiGet(getSeriesUrl(win.signals));
                // t_last — момент последней записи во всей базе (сервер кладёт
                // его в каждый /api/series-ответ); подсказка в панели Archive.
                if (resp.t_last != null) {
                    archLastMs = Math.round(resp.t_last * 1000);
                    setLastDataHint('charts');
                    setLastDataHint('bits');
                }
                const byTag = new Map();
                for (const s of resp.series) byTag.set(s.tag_id, s);
                const tStart = resp.t_start;
                const tEnd = resp.t_end;
                // Помним полный интервал загрузки: он нужен кнопке «A X», т.к.
                // ниже sig.t_start/t_end зум перезаписывает видимым окном.
                win.fullT0 = tStart;
                win.fullT1 = tEnd;
                // Шаг сетки ответа соответствует ширине запрошенного окна.
                win.loadedSpan = tEnd - tStart;

                for (const sig of win.signals) {
                    const s = byTag.get(sig.tag.id);
                    if (s && s.times && s.times.length > 0) {
                        Object.assign(sig, { times: s.times, values: s.values, t_start: tStart, t_end: tEnd });
                    } else {
                        emptySignals.push(sig.tag.name);
                    }
                }
            } catch (e) {
                if (isArchive && forceFit) {
                    for (const sig of win.signals) emptySignals.push(sig.tag.name);
                }
            }
        }
        // Live-тик с уже построенным графиком и тем же составом сигналов:
        // обновляем массивы через setData БЕЗ destroy/new uPlot. Пересоздание
        // графика каждую секунду (canvas + все слушатели + Path2D) давало
        // регулярный микрофриз. Пересоздание остаётся для явной загрузки
        // (forceFit), первого построения и смены состава/темы — они сами зовут
        // rebuildChartWindow. suppressReload гасим вручную: setData+setScale
        // программные, хук setScale не должен пометить окно зумированным.
        const liveInPlace = !forceFit && !isArchive && win.chart && win.signals.length;
        if (liveInPlace) {
            win.suppressReload = true;
            applySeriesData(win, win.chart);
            // Фит по полному интервалу последней загрузки + авто-Y, как делал
            // rebuild с fit=true: окно едет за текущим моментом.
            if (win.fullT1 > win.fullT0) win.chart.setScale('x', { min: win.fullT0, max: win.fullT1 });
            // Ручной масштаб Y (колесо/drag по шкале) live-тик не перетирает.
            if (!win.yManual) fitYToVisible(win.chart);
            Promise.resolve().then(() => { if (win.chart) win.suppressReload = false; });
        } else {
            rebuildChartWindow(win, forceFit);
        }
    }
    // Обзор суток рисуется по тегам активного окна — пересобираем его при
    // явной загрузке архива (смена даты/режима/состава сигналов).
    // skipOverview — «⤓ Выбранное»: график сужается до выделения, но обзор
    // должен остаться на полном диапазоне из панели.
    if (isArchive && forceFit && !skipOverview) loadArchOverview();
    else if (!isArchive) hideArchOverview();
    // Раньше пустой ответ молча оставлял на экране старый график («тишина»).
    // Теперь при явной загрузке архива говорим, что данных в окне нет.
    if (isArchive && forceFit && emptySignals.length) {
        const start = document.getElementById('charts-arch-start').value;
        const dur = document.getElementById('charts-arch-dur').value;
        alertBox('Архив', `Нет данных за период ${start} + ${dur}\nСигналы: ${emptySignals.join(', ')}`);
    }
}

// ------------------------------------------------- битовые дорожки на Charts
// Как в IBAPDA: сигнал типа BOOL рисуется не по шкале Y, а цифровой
// дорожкой внизу окна. Дорожки идут стопкой без наложений: импульс 0→1
// занимает 4% высоты, следующая дорожка сдвинута на 6% выше
// (2% — визуальный зазор). Линия рисуется по обоим уровням, поэтому
// «ноль» дорожки виден всегда; участок со значением 1 закрашивается сплошь
// цветом сигнала. Порядок стопки совпадает с легендой: первый BOOL —
// самая верхняя полоса. Остальные типы сигналов — как раньше
// (stepped по шкале Y).
const BIT_LANE_STEP = 0.06; // сдвиг каждой следующей дорожки вверх — 6%
const BIT_LANE_H = 0.04;    // высота импульса 0→1 — 4% (зазор между полосами 2%)
const BIT_LANE_BASE = 0.01; // «ноль» нижней дорожки — на 1% от нижнего края

function isBitSignal(s) {
    return ((s.tag && s.tag.data_type) || '').toUpperCase() === 'BOOL';
}

/// Кастомный paths для uPlot: классическая цифровая дорожка в пиксельных
/// координатах (не зависит от шкалы Y). Линия рисуется сплошной ступенчатой
/// трассой по обоим уровням — «0» и «1», поэтому полоса дорожки видна даже
/// при нулевом сигнале; участки со значением 1 дополнительно заливаются
/// сплошь цветом сигнала.
function bitLanePaths(u, si, i0, i1, lane) {
    const stroke = new Path2D();
    const fill = new Path2D();
    const bb = u.bbox;
    const H = bb.height;
    const y0 = bb.top + H - (BIT_LANE_BASE + lane * BIT_LANE_STEP) * H; // «ноль» дорожки
    const y1 = y0 - BIT_LANE_H * H;                                     // «единица» дорожки
    const xs = u.data[0], vs = u.data[si];
    let started = false, curLvl = y0;
    for (let i = i0; i <= i1 && i < vs.length; i++) {
        const v = vs[i];
        if (v == null || xs[i] == null) { started = false; continue; }
        const x = u.valToPos(xs[i], 'x', true);
        const lvl = Math.abs(v) > 0.5 ? y1 : y0;
        if (!started) {
            stroke.moveTo(x, lvl);
            started = true;
        } else {
            // Ступенька: сначала по горизонтали до x на старом уровне,
            // затем вертикаль на новый (stepped align=1).
            stroke.lineTo(x, curLvl);
            stroke.lineTo(x, lvl);
        }
        // Заливка «1» — прямоугольник до следующей точки (или до правого
        // края окна, если это последний отсчёт).
        if (lvl === y1) {
            const j = i + 1;
            const cont = j <= i1 && j < vs.length && vs[j] != null && xs[j] != null;
            const x2 = cont ? u.valToPos(xs[j], 'x', true) : bb.left + bb.width;
            if (x2 > x) {
                fill.moveTo(x, y1); fill.lineTo(x2, y1);
                fill.lineTo(x2, y0); fill.lineTo(x, y0);
                fill.closePath();
            }
        }
        curLvl = lvl;
    }
    // Держим значение до правого края окна (как stepped-сигналы).
    if (started) stroke.lineTo(bb.left + bb.width, curLvl);
    return { stroke, fill, clip: null, band: null, gaps: null, flags: 1 };
}

/// Собирает series для uPlot по сигнальному составу окна: битовые — в
/// дорожки снизу (lane 0, 1, ...), остальные — обычные stepped-кривые.
/// Возвращает индексы битовых серий (uPlot: 1..N), чтобы автомасштаб Y
/// их игнорировал — иначе 0/1 дорожек «сплющивают» аналоговые сигналы.
function buildChartSeries(win) {
    const series = [{ label: "Time" }];
    const bitSi = [];
    // Полосы: lowest lane — самый нижний BOOL в списке, так что порядок
    // дорожек на графике совпадает с легендой (первый BOOL — верхняя полоса).
    const bitIdx = win.signals.reduce((acc, s, i) => (isBitSignal(s) ? acc.concat(i) : acc), []);
    const bottomLane = Math.max(0, bitIdx.length - 1);
    let k = -1;
    win.signals.forEach((s, idx) => {
        const color = COLORS[idx % COLORS.length];
        if (isBitSignal(s)) {
            k++;
            const lane = bottomLane - k;
            series.push({
                label: s.tag.name, stroke: color, fill: color, width: 1.5,
                points: { show: false },
                paths: (u, si, i0, i1) => bitLanePaths(u, si, i0, i1, lane),
            });
            bitSi.push(idx + 1);
        } else {
            series.push({ label: s.tag.name, stroke: color, width: 2, paths: uPlot.paths.stepped({ align: 1 }) });
        }
    });
    return { series, bitSi };
}

/// Начальный диапазон Y по аналоговым сигналам (битовые дорожки не участвуют).
/// null — когда аналоговых нет или данных нет: пусть uPlot масштабирует сам.
function chartYRange(win) {
    let lo = Infinity, hi = -Infinity;
    for (const s of win.signals) {
        if (isBitSignal(s) || !s.values) continue;
        for (const v of s.values) {
            if (v == null) continue;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
        }
    }
    if (lo === Infinity) return null;
    if (!(hi > lo)) { lo -= 1; hi += 1; }
    const pad = (hi - lo) * 0.05;
    return { min: lo - pad, max: hi + pad };
}

function rebuildChartWindow(win, forceFit = false) {
    const root = document.querySelector(`.chart-window[data-window-id="${win.id}"]`);
    const box = root?.querySelector('.chart-box');
    const legend = root?.querySelector('.chart-legend');
    if (!box || !legend) return;
    win.chart?.destroy();
    box.querySelectorAll('canvas, .uplot').forEach(el => el.remove());
    renderLegend(win, legend);
    if (!win.signals.length) return;

    const baseTimes = win.signals[0].times;
    const data = [baseTimes];
    const { series, bitSi } = buildChartSeries(win);
    win.bitSi = bitSi;   // для fitYToVisible: не пускать 0/1 дорожек в автомасштаб Y
    win.signals.forEach((s) => data.push(s.values));
    const tMin = win.signals[0].t_start || baseTimes[0];
    const tMax = win.signals[0].t_end || baseTimes[baseTimes.length - 1];
    const fit = !win.zoomed || forceFit;
    if (fit) initCursorsFromRange(win.cursors, tMin, tMax, forceFit);
    const tc = themeColors();
    // Y фиксируем по аналоговым сигналам только когда в окне есть битовые
    // дорожки: их 0/1 иначе сплющивают автомасштаб. Без бит — всё как
    // раньше (uPlot сам вписывает кривые); когда биты есть, но аналогов
    // нет, остаётся авто-диапазон 0…1.
    // Ручной масштаб Y (колесо/drag по шкале) переживает пересборку графика;
    // forceFit (явная загрузка, dblclick, «🔍 100%») возвращает автомат.
    if (forceFit) { win.yManual = false; win.yRange = null; }
    const yR = (win.yManual && win.yRange)
        ? win.yRange
        : (bitSi.length ? chartYRange(win) : null);
    const opts = {
        width: box.clientWidth || 1000, height: box.clientHeight || 400,
        scales: {
            x: { time: true, min: fit ? tMin : undefined, max: fit ? tMax : undefined },
            y: yR ? { min: yR.min, max: yR.max, auto: !win.yManual } : {},
        },
        plugins: [wheelZoomPlugin('charts', win.cursors), notesPlugin(win)],
        axes: [{ stroke: tc.axis, grid: { stroke: tc.grid } }, { stroke: tc.axis, grid: { stroke: tc.grid } }],
        series, cursor: { drag: { x: true, y: chartsRectZoom, dist: 16 } },
        // ВАЖНО: значения opts.hooks uPlot вызывает как массивы (hooks[name].forEach),
        // в отличие от хуков плагина, которые он сам нормализует через concat. Голая
        // функция здесь роняет инициализацию графика (TypeError: forEach is not a
        // function) — канва остаётся пустой, сигнал на график не добавляется.
        hooks: {
            // Динамическая подгрузка при смене масштаба. uPlot 1.6 вызывает этот
            // хук сигнатурой (self, scaleKey) — границы читаем из u.scales.x.
            // Программные перерисовки (init, fit, live-тик, свой setData) помечены
            // win.suppressReload — на них НЕ реагируем. Реагируем только на
            // пользовательский wheel/drag-zoom, который сам ставит setScale.
            setScale: [(u, scaleKey) => {
                const w = chartWindows.find(x => x.chart === u);
                if (!w || w.suppressReload) return;
                if (scaleKey === 'y') {
                    // uPlot сам пересчитывает Y при зуме/пане по времени —
                    // это НЕ действие пользователя. Считаем «ручным» только
                    // явное выделение рамкой («ЗУМ окна»). Пока yManual уже
                    // включён (колесо/драг по шкале Y) — обновляем диапазон
                    // для всякого (рамочный зум, перебор курсоров).
                    if (!w.yManual && !chartsRectZoom) return;
                    setYManual(w, true, { min: u.scales.y.min, max: u.scales.y.max });
                    return;
                }
                if (scaleKey !== 'x') return;
                // w.autoScaleExit ставит кнопка «x→ 100%»: хук setScale в uPlot
                // асинхронный и иначе перезаписал бы сброс флага после выхода из зума.
                if (w.autoScaleExit) { w.autoScaleExit = false; w.zoomed = false; }
                else w.zoomed = true;
                // Догрузка нужна только когда видимое окно ВЫХОДИТ за загруженное
                // покрытие (с запасом 2× на шаг зума). Если край уже есть в данных,
                // запрос не уходит — иначе колесо «дёргает» сервер на каждый тик.
                const vm = u.scales.x.min, vx = u.scales.x.max;
                if (!(vx > vm) || !w.signals.length) return;
                if (!needReload(w, vm, vx)) return;
                scheduleZoomReload(w);
            }]
        }
    };
    // На время конструирования гасим хук: uPlot на init сам дёргает setScale
    // (асинхронно, в microtask), и мы должны это проигнорировать.
    win.suppressReload = true;
    win.chart = new uPlot(opts, data, box);
    // Снимаем флаг уже ПОСЛЕ того, как отработает microtask инициализации uPlot.
    Promise.resolve().then(() => { if (win.chart) win.suppressReload = false; });
    bindLegendValues(win, win.chart);
    if (win.id === activeWindowId) { mainChart = win.chart; refreshHeaderCursors(); }
}

/// Перезаписать массивы графика без пересоздания uPlot и без сброса масштаба.
/// setData(data, false) сохраняет текущий zoomed-интервал по X.
function applySeriesData(win, u) {
    const newData = [win.signals[0].times];
    win.signals.forEach((s) => newData.push(s.values));
    win.suppressReload = true;
    u.setData(newData, false);
    // uPlot при setData(data, false) НЕ вызывает commit — массивы меняются, но
    // canvas остаётся старым. После зума рамкой (одно событие, без следующих
    // шагов колеса) новые данные висели невидимыми до любого следующего
    // setScale. Явный redraw рисует их сразу; commit внутри uPlot дедуплицируется,
    // поэтому следующий setScale не даст двойной перерисовки.
    u.redraw();
    Promise.resolve().then(() => { if (win.chart === u) win.suppressReload = false; });
}

// ---------------------------------------------------------------- BITS
function toggleBitsSwap() {
    bitsByteSwap = !bitsByteSwap;
    localStorage.setItem('pda_bits_byteswap', bitsByteSwap ? '1' : '0');
    updateBitsSwapButton();
    reloadBits(false);
}

function updateBitsSwapButton() {
    const btn = document.getElementById('btn-swap-bits');
    if (!btn) return;
    btn.innerText = bitsByteSwap ? '↕ Lo-Hi' : '↕ Hi-Lo';
    // Как в bits_widget.py: swap актуален только для 16-битных слов (INT16/UINT16),
    // для BYTE кнопка неактивна; включённый swap подсвечивается зелёным «add»-чипсом.
    const tag = allTags.find(x => x.id === bitsSelectedId);
    const isByte = !!tag && (tag.data_type || '').toUpperCase() === 'BYTE';
    btn.disabled = isByte;
    btn.classList.toggle('btn-add', bitsByteSwap && !isByte);
    btn.classList.toggle('btn-action', !bitsByteSwap || isByte);
}

function getBitsUrl(tagId) {
    if (document.getElementById('bits-mode').value === 'Live') {
        return `/api/points/${tagId}?span=${encodeURIComponent(document.getElementById('bits-span').value)}`;
    }
    const start = document.getElementById('bits-arch-start').value;
    const dur = document.getElementById('bits-arch-dur').value;
    return `/api/archive/${tagId}?start=${encodeURIComponent(start)}&duration=${encodeURIComponent(dur)}`;
}

const BIT_COLORS = [
    '#FF6384', '#4BC0C0', '#FFCE56', '#36A2EB', '#FF9F40', '#9966FF',
    '#C9CBCF', '#00E676', '#E91E63', '#00BCD4', '#FF5722', '#8BC34A',
    '#FFEB3B', '#9C27B0', '#795548', '#607D8B'
];

/// Аналог refreshZoomedLiveWindow для вкладки Bits. Раньше reloadBits при
/// пользовательском зуме просто return — и битовая диаграмма замирала.
async function refreshZoomedLiveBits() {
    const u = bitsChart;
    if (!u || !bitsSelectedId) return;
    const vm = u.scales.x.min, vx = u.scales.x.max;
    if (!(vx > vm)) return;
    const width = vx - vm;
    const nowSec = Date.now() / 1000;
    const margin = Math.max(width, 60);
    const follow = liveWindowFollows(vx, nowSec);
    // Окно в прошлом и внутри покрытия — новые биты туда не попадут.
    if (!follow && bitsCov && vm >= bitsCov[0] && vx <= bitsCov[1] &&
        !(bitsLoadedSpan && (vx - vm) * RELOAD_ZOOMIN < bitsLoadedSpan)) return;

    let payload;
    try {
        payload = await apiGet(`/api/archive/${bitsSelectedId}?t0=${(vm - margin).toFixed(3)}&t1=${(vx + margin).toFixed(3)}`);
    } catch (e) { return; }
    if (bitsChart !== u) return;
    bitsCov = [vm - margin, vx + margin];
    bitsLoadedSpan = width;
    if (!payload.times || !payload.times.length) return;

    const tag = allTags.find(x => x.id === bitsSelectedId);
    const nBits = (tag && (tag.data_type || '').toUpperCase() === 'BYTE') ? 8 : 16;

    bitsSuppressReload = true;
    u.setData(bitsSeriesArrays(payload, nBits), false);
    // setData(..., false) не вызывает commit: без redraw новые данные лежат
    // в массивах, но canvas остаётся старым до следующего setScale.
    u.redraw();
    Promise.resolve().then(() => { if (bitsChart === u) bitsSuppressReload = false; });

    if (follow) u.setScale('x', { min: nowSec - width, max: nowSec });
}

async function reloadBits(forceFit = false) {
    if (!bitsSelectedId) return;
    if (forceFit) userZoomedBits = false;
    if (!forceFit && userZoomedBits) {
        // Live-режим: догружаем видимое окно, масштаб не сбрасывается
        await refreshZoomedLiveBits();
        return;
    }
    let payload;
    try { payload = await apiGet(getBitsUrl(bitsSelectedId)); }
    catch (e) { return; }
    const box = document.getElementById('uplot-bits');
    box.innerHTML = '';
    if (bitsChart) { bitsChart.destroy(); bitsChart = null; }
    if (!payload.times || payload.times.length === 0) return;

    const tag = allTags.find(x => x.id === bitsSelectedId);
    const nBits = (tag && (tag.data_type || '').toUpperCase() === 'BYTE') ? 8 : 16;

    const data = bitsSeriesArrays(payload, nBits);
    const series = [{ label: "Time" }];
    for (let b = 0; b < nBits; b++)
        series.push({ label: `Bit ${b}`, stroke: BIT_COLORS[b], width: 1.5, paths: uPlot.paths.stepped({ align: 1 }) });

    let tMin = payload.t_start || payload.times[0];
    let tMax = payload.t_end || payload.times[payload.times.length - 1];
    bitsFullT0 = tMin; bitsFullT1 = tMax;   // для кнопки «x→ 100%»
    // Покрытие реальными точками — для решения «нужна ли догрузка» при зуме.
    bitsCov = [payload.times[0], payload.times[payload.times.length - 1]];
    // Ширина окна запроса: по ней сервер считал шаг сетки (для reload на зуме in).
    bitsLoadedSpan = tMax - tMin;

    const fit = !userZoomedBits || forceFit;
    if (fit) initCursorsFromRange(bitsCursors, tMin, tMax, forceFit);
    const tc = themeColors();
    const opts = {
        width: box.clientWidth || 1200, height: box.clientHeight || 600,
        scales: {
            x: { time: true, min: (!userZoomedBits || forceFit) ? tMin : undefined, max: (!userZoomedBits || forceFit) ? tMax : undefined },
            y: { min: -0.5, max: nBits + 0.5 }
        },
        plugins: [wheelZoomPlugin('bits', bitsCursors)],
        axes: [
            { stroke: tc.axis, grid: { stroke: tc.grid } },
            { stroke: tc.axis, grid: { stroke: tc.grid }, values: () => [], size: 90 }
        ],
        hooks: {
            draw: [(self) => drawBitsTickLabels(self, nBits)],
            // Догрузка краёв при зуме/пане, как на Charts. Хук асинхронный,
            // поэтому границы читаем из u.scales.x внутри отложенного вызова.
            setScale: [(u, k) => { if (k === 'x') onBitsScaleChange(u); }],
        },
        series, cursor: { drag: { x: true, y: bitsRectZoom, dist: 16 } }
    };
    bitsSuppressReload = true;
    const u = new uPlot(opts, data, box);
    bitsChart = u;
    // Игним setScale от инициализации uPlot (microtask) — это не пользовательский зум.
    Promise.resolve().then(() => { if (bitsChart === u) bitsSuppressReload = false; });
    if (activeTab === 'bits') updateCursorPanel(bitsCursors);
}

/// Собирает uPlot-массивы для вкладки Bits: ось времени + 8/16 дорожек бит.
function bitsSeriesArrays(payload, nBits) {
    const data = [payload.times];
    // Bit 0 — верхняя дорожка: y = nBits-1-b. Lo-Hi меняет байты слова.
    // null (бакет вне реальных записей — «в будущем» за последней точкой) не
    // распаковываем в биты: дорожка должна обрываться, а не тянуться нулём.
    const prep = payload.values.map(v => {
        if (v == null) return null;
        let w = Math.floor(v) & 0xFFFF;
        if (bitsByteSwap && nBits === 16) w = ((w >> 8) | (w << 8)) & 0xFFFF;
        return w;
    });
    for (let b = 0; b < nBits; b++) {
        const pos = nBits - 1 - b;
        data.push(prep.map(w => (w == null ? null : pos + (((w >> b) & 1) * 0.75))));
    }
    return data;
}

/// Догрузка краёв при зуме/пане вкладки Bits. Аналогично Charts: запрос с
/// запасом, троттлинг, устаревший ответ не применяем. Окно грузим через
/// /api/archive?t0/t1 — история доступна и в live-режиме за тот же интервал.
function onBitsScaleChange(u) {
    if (bitsSuppressReload || !bitsChart || u !== bitsChart) return;
    const vm = u.scales.x.min, vx = u.scales.x.max;
    if (!(vx > vm) || !bitsSelectedId) return;
    // За краем покрытия — догружаем; внутри, но с сузлением в RELOAD_ZOOMIN раз
    // — перезапрашиваем finer (короткие импульсы на зуме in, как на Charts).
    if (bitsCov && vm >= bitsCov[0] && vx <= bitsCov[1] &&
        !(bitsLoadedSpan && (vx - vm) * RELOAD_ZOOMIN < bitsLoadedSpan)) return;
    const st = bitsZoom || (bitsZoom = { last: 0, timer: 0, seq: 0 });
    const wait = ZOOM_RELOAD_MIN_MS - (Date.now() - st.last);
    if (wait <= 0) { st.last = Date.now(); fireBitsReload(u, st); }
    else { clearTimeout(st.timer); st.timer = setTimeout(() => { st.last = Date.now(); fireBitsReload(u, st); }, wait); }
}

function fireBitsReload(u, st) {
    const vm = u.scales.x.min, vx = u.scales.x.max;
    const margin = Math.max(vx - vm, 60);
    const q0 = vm - margin, q1 = vx + margin;
    const tag = allTags.find(x => x.id === bitsSelectedId);
    const nBits = (tag && (tag.data_type || '').toUpperCase() === 'BYTE') ? 8 : 16;
    const seq = ++st.seq;
    const url = `/api/archive/${bitsSelectedId}?t0=${q0.toFixed(3)}&t1=${q1.toFixed(3)}`;
    apiGet(url).then(payload => {
        // Устаревший ответ или пересобранный график — не применяем.
        if (st.seq !== seq || bitsChart !== u) return;
        // Покрытием считаем ЗАПРОШЕННОЕ окно, даже если точек нет: на краю
        // базы это защищает от повторных запросов на каждый тик колеса.
        bitsCov = [q0, q1];
        // Ширина ВИДИМОГО окна, под которую реально нужна сетка: с ней
        // сравниваем последующее сужение (см. RELOAD_ZOOMIN на Charts).
        bitsLoadedSpan = vx - vm;
        if (!payload.times || !payload.times.length) return;
        bitsSuppressReload = true;
        u.setData(bitsSeriesArrays(payload, nBits), false);
        // Та же причина, что и в applySeriesData: setData(..., false) без commit
        // не перерисовывает — после зума рамкой данные появлялись не сразу.
        u.redraw();
        Promise.resolve().then(() => { if (bitsChart === u) bitsSuppressReload = false; });
    }).catch(() => {});
}

// ---------------------------------------------------------------- экспорт PNG/PDF

// Метка времени для имён выгружаемых файлов: 20261102_143005.
// Функция вызывается из exportActiveChartPng — раньше её не было вовсе,
// и экспорт PNG падал с ReferenceError.
function exportStamp() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Светлая тема для экспорта: белый фон, тёмные оси/сетка.
const LIGHT_THEME = { axis: '#303030', grid: '#E0E0E0', plotBg: '#FFFFFF' };

/** Захватить PNG графика win. lightMode=true → перерисовать в белой теме. */
function chartPngBlob(win, lightMode = false) {
    return new Promise(resolve => {
        const src = win.chart?.ctx?.canvas;
        if (!src || !src.width || !src.height) {
            resolve(null);
            return;
        }

        const root = document.querySelector(`.chart-window[data-window-id=\"${win.id}\"]`);
        const legendEl = root?.querySelector('.chart-legend');

        // Собираем строки легенды из DOM (как на экране: имя + значение + цвет линии)
        const legendRows = [];
        if (legendEl && legendEl.style.display !== 'none') {
            for (const row of legendEl.querySelectorAll('.legend-row')) {
                const nameEl = row.querySelector('.legend-name');
                const lineEl = row.querySelector('.legend-line');
                const valEl = row.querySelector('.legend-val');
                if (nameEl && lineEl) {
                    legendRows.push({
                        name: nameEl.textContent,
                        color: lineEl.style.backgroundColor || '#666666',
                        val: valEl ? valEl.textContent : ''
                    });
                }
            }
        }
        const legendRowH = 18;
        const legendPad = 16;
        const legendHeight = legendRows.length ? legendRows.length * legendRowH + legendPad : 0;

        const drawLegend = (ctx, width, startY, textColor) => {
            if (legendRows.length === 0) return;
            ctx.font = '18px sans-serif';
            ctx.textBaseline = 'middle';
            let y = startY + legendPad / 2 + legendRowH / 2;
            for (const row of legendRows) {
                // Цветная линия сигнала
                ctx.fillStyle = row.color;
                ctx.fillRect(10, y - 2, 30, 4);
                // Имя сигнала цветом сигнала
                ctx.fillStyle = row.color;
                ctx.fillText(row.name, 48, y);
                // Текущее значение справа, нейтральный цвет
                if (row.val) {
                    ctx.fillStyle = textColor;
                    ctx.textAlign = 'right';
                    ctx.fillText(row.val, width - 10, y);
                    ctx.textAlign = 'left';
                }
                y += legendRowH;
            }
        };

        if (!lightMode) {
            // Текущая тема: берём canvas + фон из CSS-переменной, добавляем легенду под графиком
            const bg = getComputedStyle(document.body).getPropertyValue('--plot-bg').trim() || '#181818';
            const out = document.createElement('canvas');
            out.width = src.width;
            out.height = src.height + legendHeight;
            const ctx = out.getContext('2d');
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, out.width, out.height);
            ctx.drawImage(src, 0, 0);
            drawCursorExport(ctx, out.width, win.cursors, false);
            const textColor = getComputedStyle(document.body).getPropertyValue('--text').trim() || '#ffffff';
            drawLegend(ctx, out.width, src.height, textColor);
            out.toBlob(b => resolve(b), 'image/png');
            return;
        }
        // Светлая тема: временно пересоздаём uPlot с белой темой
        const box = root?.querySelector('.chart-box');
        if (!box) { resolve(null); return; }

        // Сохраняем данные
        const baseTimes = win.signals[0].times;
        const data = [baseTimes];
        const { series } = buildChartSeries(win);
        win.signals.forEach((s) => data.push(s.values));

        // Текущий видимый диапазон X (с учётом зума пользователя), а не полный диапазон данных.
        const curX = win.chart?.scales?.x;
        const tMin = curX ? curX.min : (win.signals[0].t_start || baseTimes[0]);
        const tMax = curX ? curX.max : (win.signals[0].t_end || baseTimes[baseTimes.length - 1]);
        const origChart = win.chart;

        // Создаём временный график с белой темой
        const yR = chartYRange(win);
        const opts = {
            width: box.clientWidth || 1000, height: box.clientHeight || 400,
            scales: {
                x: { time: true, min: tMin, max: tMax },
                y: yR ? { min: yR.min, max: yR.max } : {},
            },
            plugins: [],
            axes: [
                { stroke: LIGHT_THEME.axis, grid: { stroke: LIGHT_THEME.grid } },
                { stroke: LIGHT_THEME.axis, grid: { stroke: LIGHT_THEME.grid } }
            ],
            series, cursor: false,
        };
        const tmpChart = new uPlot(opts, data, box);
        // Даем uPlot отрисовать
        requestAnimationFrame(() => {
            const tmpCanvas = tmpChart.ctx.canvas;
            const out = document.createElement('canvas');
            out.width = tmpCanvas.width;
            out.height = tmpCanvas.height + legendHeight;
            const ctx = out.getContext('2d');
            ctx.fillStyle = LIGHT_THEME.plotBg;
            ctx.fillRect(0, 0, out.width, out.height);
            ctx.drawImage(tmpCanvas, 0, 0);
            drawCursorExport(ctx, out.width, win.cursors, true);
            drawNotesExport(ctx, tmpChart, win.notes);
            drawLegend(ctx, out.width, tmpCanvas.height, '#000000');
            // Легенда снизу (цветные подписи) оставляем,
            // а черный фон/текст под legends высотой регулируется через legendHeight
            
            tmpChart.destroy();
            out.toBlob(b => resolve(b), 'image/png');
        });
    });
}

// Экспорт активного окна графика в PNG (аналог «Сохранить как изображение»).
// Перед сохранением спрашивает пользователя: на сервер (как раньше — файл
// пишет бэкенд и возвращает путь) или на клиент (прямое скачивание файла
// браузером через blob URL).
async function exportActiveChartPng() {
    const win = getActiveWindow();
    if (!win || !win.chart || !win.signals.length) {
        alertBox('Экспорт PNG', 'На активном графике нет сигналов');
        return;
    }
    try {
        // Экспорт PNG — то, что видит пользователь на экране (текущая тема + зум).
        const blob = await chartPngBlob(win, false);
        if (!blob) throw new Error('canvas не вернул изображение');
        const name = `pda_chart_${exportStamp()}.png`;

        const choice = await confirmBox(
            `Экспорт PNG: «${name}»\nКуда сохранить файл?`,
            { yes: 'На сервер', no: 'На клиент', cancel: 'Отмена' },
        );
        if (choice === null) return; // пользователь отменил

        if (choice === true) {
            // Вариант 1 — сохранить на сервере (POST /api/export/png).
            const r = await fetch(`/api/export/png?name=${encodeURIComponent(name)}`, {
                method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob,
            });
            const text = await r.text();
            if (!r.ok) throw new Error(text || `HTTP ${r.status}`);
            const j = JSON.parse(text);
            alertBox('Экспорт PNG', `Сохранено на сервере (${Math.round(j.bytes / 1024)} КБ):\n${j.path}`);
        } else {
            // Вариант 2 — выгрузить на клиент (прямое скачивание браузером).
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            alertBox('Экспорт PNG', `Файл «${name}» отправлен на скачивание`);
        }
    } catch (e) {
        alertBox('Экспорт PNG', `Не удалось сохранить: ${e.message}`, true);
    }
}

// Сбор легенды из DOM-элемента легенды окна.
function collectLegendRows(win) {
    const root = document.querySelector(`.chart-window[data-window-id="${win.id}"]`);
    const legendEl = root?.querySelector('.chart-legend');
    const rows = [];
    if (legendEl) {
        for (const row of legendEl.querySelectorAll('.legend-row')) {
            const nameEl = row.querySelector('.legend-name');
            const lineEl = row.querySelector('.legend-line');
            if (nameEl && lineEl) {
                rows.push({ name: nameEl.textContent, color: lineEl.style.backgroundColor });
            }
        }
    }
    return rows;
}

// Заголовок страницы PDF для окна графика: имя первого сигнала + счётчик
// остальных (окно графика не имеет собственного названия в UI).
function chartWindowTitle(win) {
    const first = win.signals[0]?.tag?.name;
    if (!first) return '';
    const extra = win.signals.length - 1;
    return extra > 0 ? `${first} +${extra}` : first;
}

// Экспорт PDF — ВСЕ окна графиков. Каждое окно — одна страница в PDF.
async function exportAllChartsPdf() {
    const wins = chartWindows.filter(w => w.chart && w.signals.length);
    if (!wins.length) {
        alertBox('Экспорт PDF', 'Нет графиков для экспорта');
        return;
    }

    const title = `PDA — ${wins.length} график(ов)`;

    // Спрашиваем, куда сохранить PDF
    const choice = await confirmBox(
        `Экспорт PDF: \"${title}\"\\nКуда сохранить файл?`,
        { yes: 'На сервер', no: 'На клиент', cancel: 'Отмена' },
    );
    if (choice === null) return; // пользователь отменил

    if (choice === true) {
        // Вариант 1 — сохранить на сервере (POST /api/export/pdf)
    try {
        // 1) Захватываем все окна в светлой теме
        const charts = [];
        for (const win of wins) {
            const pngBlob = await chartPngBlob(win, true); // light mode
            if (pngBlob) {
                charts.push({ win, pngBlob });
            }
        }
        if (!charts.length) throw new Error('Не удалось захватить графики');

        // 2) Отправляем на сервер: chart_i.png, title_i, legend_name_i[]/legend_color_i[]
        const formData = new FormData();
        formData.append('title', title);
        for (let i = 0; i < charts.length; i++) {
            const { win, pngBlob } = charts[i];
            formData.append(`chart_${i}`, pngBlob, `chart_${i}.png`);
            // Титул сигнала сверху не включаем (пользователь попросил убрать)
            for (const row of collectLegendRows(win)) {
                // Легенда снизу не включаем (пользователь попросил убрать)
            // Курсоры X1/X2/ΔТ остаются dzięki drawCursorExport выше
            
            }
        }


        // 3) Запрашиваем PDF
        const r = await fetch('/api/export/pdf?count=' + charts.length, {
            method: 'POST', body: formData,
        });
        const text = await r.text();
        if (!r.ok) throw new Error(text || `HTTP ${r.status}`);
        const j = JSON.parse(text);
        alertBox('Экспорт PDF', `Сохранено (${Math.round(j.bytes / 1024)} КБ):\n${j.path}`);
    } catch (e) {
        alertBox('Экспорт PDF', `Не удалось сохранить: ${e.message}`, true);
    }
    } else {
        // Вариант 2 — выгрузить на клиент (прямое скачивание браузером)
        // Сначала захватываем PNG для всех графиков
        const charts2 = [];
        for (const win of wins) {
            const pngBlob = await chartPngBlob(win, true); // light mode
            if (pngBlob) {
                charts2.push({ win, pngBlob });
            }
        }
        if (!charts2.length) throw new Error('Не удалось захватить графики');

        // Формируем данные для отправкиы
        const formData2 = new FormData();
        formData2.append('title', title);
        for (let i = 0; i < charts2.length; i++) {
            const { win, pngBlob } = charts2[i];
            formData2.append(`chart_${i}`, pngBlob, `chart_${i}.png`);
            // Титул сигнала сверху не включаем (пользователь попросил убрать)
// formData2.append(`title_${i}`, chartWindowTitle(win));
        }

        // Отправляем на сервер для генерации PDF и получаем его сразу в ответе
        // (client=1 — сервер не пишет файл к себе, иначе в «Загрузках» будет два файла).
        const r = await fetch('/api/export/pdf?count=' + charts2.length + '&client=1', {
            method: 'POST', body: formData2,
        });
        if (!r.ok) {
            const text = await r.text();
            throw new Error(text || `HTTP ${r.status}`);
        }
        const blob = await r.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `pda_pdf_${exportStamp()}.pdf`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        alertBox('Экспорт PDF', `Файл отправлен на скачивание`);
    }
}

// ---------------------------------------------------------------- BITS
function drawBitsTickLabels(self, nBits) {
    const ctx = self.ctx;
    const axis = self.axes[1];
    if (!axis || !axis._show) return;
    const dpr = uPlot.pxRatio;
    const gap = axis.gap * dpr;
    const tickSize = axis.ticks.show ? Math.round(axis.ticks.size * dpr) : 0;
    const x = Math.round(axis._pos * dpr) - (tickSize + gap);
    ctx.font = axis.font[0];
    ctx.fillStyle = axis.stroke(self, 1) || '#888';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let t = 0; t < nBits; t++) {
        const y = self.valToPos(t, 'y', true);
        ctx.fillText(`Bit ${nBits - 1 - t}`, x, y - 7 * dpr);
    }
}

function resizeBits() {
    const box = document.getElementById('uplot-bits');
    if (bitsChart && box && box.clientWidth > 0 && box.clientHeight > 0) {
        bitsChart.setSize({ width: box.clientWidth, height: box.clientHeight });
    }
}

new ResizeObserver(resizeBits).observe(document.getElementById('uplot-bits'));

function resizeChart(chartInstance, win) {
    const root = win && document.querySelector(`.chart-window[data-window-id="${win.id}"]`);
    const box = root?.querySelector('.chart-box');
    if (chartInstance && box && box.clientWidth > 0 && box.clientHeight > 0) {
        chartInstance.setSize({ width: box.clientWidth, height: box.clientHeight });
    }
}

window.addEventListener('resize', () => {
    if (document.getElementById('page-charts').classList.contains('active')) {
        resizeChart(mainChart, getActiveWindow());
    }
    if (document.getElementById('page-bits').classList.contains('active')) resizeBits();
});

// ---------------------------------------------------------------- live WS
// Реестр живых значений: /api/live/ws толкает {"type":"live","rows":[...]}.
// Держим карту tag_id -> row; IO-таблица подписывается через onLiveUpdate.
const liveRows = new Map();
const liveListeners = [];
function onLiveUpdate(fn) { liveListeners.push(fn); }

let wsRetries = 0;
function connectLiveWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/live/ws`);
    ws.onmessage = (ev) => {
        try {
            const msg = JSON.parse(ev.data);
            if (msg.type !== 'live') return;
            liveRows.clear();
            for (const r of msg.rows) liveRows.set(r.id, r);
            wsRetries = 0;
            liveListeners.forEach(fn => fn());
        } catch (e) { /* ignore */ }
    };
    ws.onclose = () => {
        // Экспоненциальный backoff: 1, 2, 4, ... максимум 30 секунд.
        const delay = Math.min(30000, 1000 * Math.pow(2, wsRetries++));
        setTimeout(connectLiveWs, delay);
    };
}

// ---------------------------------------------------------------- app status
// Режим опроса: true — модули опрашиваются, false — «только просмотр».
let pollingOn = true;

function updateViewOnlyButton(running) {
    const btn = document.getElementById('btn-view-only');
    if (!btn) return;
    btn.textContent = pollingOn ? '⏸ Опрос' : '▶ Опрос';
    btn.classList.toggle('btn-add', !pollingOn);
    btn.classList.toggle('btn-action', pollingOn);
    btn.title = pollingOn
        ? 'Остановить опрос всех модулей — приложение останется только для просмотра истории'
        : `Опрос остановлен (только просмотр). Модулей запущено: ${running ?? 0}`;
}

// Остановить/возобновить опрос. Остановка освобождает порты (в т.ч. Modbus
// 502), поэтому рядом можно запустить вторую копию «только для просмотра».
async function toggleViewOnly() {
    const stop = pollingOn;
    if (stop) {
        const ok = await confirmBox(
            'Остановить опрос всех модулей?\n\nОпрос ПЛК прекратится, порты освободятся, история и графики останутся доступны. Так можно запустить вторую копию приложения только для просмотра.',
            { yes: 'Остановить опрос', no: 'Отмена' });
        if (ok !== true) return;
    }
    try {
        const r = await apiPost('/api/polling', { enabled: !stop });
        pollingOn = !!r.polling;
        updateViewOnlyButton(r.running);
        if (typeof ioRefreshAll === 'function') ioRefreshAll();
        alertBox('Режим опроса', pollingOn
            ? `Опрос включён, модулей запущено: ${r.running ?? 0}`
            : 'Опрос остановлен — режим «только просмотр»');
    } catch (e) {
        alertBox('Режим опроса', `Не удалось переключить режим: ${e.message}`, true);
    }
}

async function refreshAppBadge() {
    try {
        const st = await apiGet('/api/status');
        const a = st.app || {};
        const el = document.getElementById('app-badge');
        el.title = `${st.running || 0} модулей работает`;
        el.textContent = `${a.name || 'PDA'} ${a.version || ''}`;
        pollingOn = !st.view_only;
        updateViewOnlyButton(st.running || 0);
    } catch (e) { /* сервер ещё не поднялся */ }
}

// ---------------------------------------------------------------- modal utils
// Одна общая подложка для ФОРМ (io.js/db.js строят формы через openModal);
// сообщения и подтверждения — на отдельных подложках (modal-alert,
// modal-confirm), иначе ОК в алерте затирал бы открытую под ним форму.
function closeModal() {
    const ov = document.getElementById('modal-overlay');
    ov.style.display = 'none';
    document.getElementById('modal-box').innerHTML = '';
}
function isFormOpen() {
    return document.getElementById('modal-overlay').style.display !== 'none';
}
function openModal(html, onReady) {
    const box = document.getElementById('modal-box');
    box.innerHTML = html;
    document.getElementById('modal-overlay').style.display = 'flex';
    if (onReady) onReady(box);
    // Escape закрывает только если фокус внутри модалки
    box.querySelectorAll('input,select').forEach(el => el.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); }));
}

// Закрытие по клику вне формы — только если и нажатие, и отпускание были на
// затемнении. Иначе любой «лишний» клик (WebView2 отдаёт click элементу под
// закрывающейся подсказкой/селектом, либо пользователь дотащил выделение текста
// за край формы) мгновенно закрывал форму и терял введённые данные.
let modalDownOnOverlay = false;
document.getElementById('modal-overlay').addEventListener('mousedown', e => {
    modalDownOnOverlay = e.target.id === 'modal-overlay';
});
document.getElementById('modal-overlay').addEventListener('click', e => {
    const hit = e.target.id === 'modal-overlay';
    if (hit && modalDownOnOverlay) closeModal();
    modalDownOnOverlay = false;
});
document.getElementById('modal-box').addEventListener('click', e => e.stopPropagation());

// Подтверждение: resolve(true/false), cancel -> null.
function confirmBox(text, { yes = 'Да', no = 'Нет', cancel = null } = {}) {
    return new Promise(resolve => {
        const ov = document.getElementById('modal-confirm');
        document.getElementById('confirm-text').textContent = text;
        const bY = document.getElementById('confirm-yes'), bN = document.getElementById('confirm-no'), bC = document.getElementById('confirm-cancel');
        bY.textContent = yes; bN.textContent = no;
        bC.style.display = cancel ? '' : 'none';
        if (cancel) bC.textContent = cancel;
        ov.style.display = 'flex';
        const done = (val) => { ov.style.display = 'none'; bY.onclick = bN.onclick = bC.onclick = null; resolve(val); };
        bY.onclick = () => done(true);
        bN.onclick = () => done(false);
        bC.onclick = () => done(null);
    });
}

// Простое сообщение (аналог QMessageBox.information/critical).
// Своя подложка: сообщение может появиться поверх открытой формы (например
// «Сохранено» или текст ошибки) — форма под ним обязана остаться живой.
function alertBox(title, message, isError = false) {
    document.getElementById('alert-box').innerHTML = `<h3>${escHtml(title)}</h3>
        <div class="confirm-text" style="color:${isError ? 'var(--error)' : 'var(--text)'}">${escHtml(message)}</div>
        <div class="confirm-btns"><button class="btn-action" onclick="closeAlertBox()">ОК</button></div>`;
    document.getElementById('modal-alert').style.display = 'flex';
}
function closeAlertBox() {
    document.getElementById('modal-alert').style.display = 'none';
    document.getElementById('alert-box').innerHTML = '';
}

// ---------------------------------------------------------------- live-обновление
// Каждые 1000 мс опрашиваем /api/points для обновления статус-панели.
// reloadCharts/reloadBits — async: если ответ сервера идёт дольше секунды,
// следующий тик не должен запускаться поверх (наложение пересозданий графика
// превращало единичный фриз в каскад). busy-флаг пропускает тик, пока
// предыдущая перезагрузка не завершилась.
let chartsReloadBusy = false;
let bitsReloadBusy = false;
setInterval(async () => {
    const isChartsActive = document.getElementById('page-charts').classList.contains('active');
    const isBitsActive = document.getElementById('page-bits').classList.contains('active');
    const hasSignals = chartWindows.some(w => w.signals.length > 0);
    if (isChartsActive && hasSignals && !chartsPaused && mouseHeldCharts === 0 &&
        !chartsReloadBusy && document.getElementById('charts-mode').value === 'Live') {
        chartsReloadBusy = true;
        try { await reloadCharts(false); } finally { chartsReloadBusy = false; }
    }
    if (isBitsActive && !bitsPaused && mouseHeldBits === 0 &&
        !bitsReloadBusy && document.getElementById('bits-mode').value === 'Live') {
        bitsReloadBusy = true;
        try { await reloadBits(false); } finally { bitsReloadBusy = false; }
    }
}, 1000);

setInterval(refreshAppBadge, 5000);

// ---------------------------------------------------------------- init
(async function init() {
    if (localStorage.getItem('pda_web_theme') === 'light') document.body.classList.add('light');
    updateThemeButton();
    // Шапка окна должна соответствовать теме, выбранной в прошлый раз.
    syncWindowTheme();
    initDateTimeInputs();
    if (bitsByteSwap) updateBitsSwapButton();
    // Очистка автозаполнения WebView2: если браузер подставил что-то в поле
    // поиска (например, логин из вкладки Database), сбрасываем. Поля стартов
    // невидимыми readonly — readonly Chromium не автозаполняет.
    const ioSearch = document.getElementById('io-search');
    if (ioSearch) ioSearch.value = '';
    const treeFilter = document.getElementById('tree-filter');
    if (treeFilter) treeFilter.value = '';
    await fetchTags();
    addChartWindow();
    resetLegacyChartState();
    connectLiveWs();
    refreshAppBadge();
    // Справочник драйверов нужен IO-вкладке сразу (конструкторы адресов)
    try { driverTypes = (await apiGet('/api/drivers/info')).types || []; } catch (e) { driverTypes = []; }
})();
