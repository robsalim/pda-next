//! Наборы сигналов на вкладке Charts — хранение на стороне сервера.
//!
//! Хранилище общее для всех клиентов: файл лежит рядом с `db_config.json` и
//! доступен любому браузеру, открывшему интерфейс этого сервера. Не
//! localStorage: desktop-оболочка поднимает сервер на эфемерном порту
//! (`127.0.0.1:0`), а localStorage изолирован по origin (host:port), поэтому
//! браузерное хранилище не пережило бы перезапуск `pda-desktop.exe`.
//!
//! В хранилище только именованные наборы, сохранённые кнопкой
//! «💾 Сохранить набор». Текущий состав НЕ автозаписывается: старт и
//! обновление вкладки — пустой график, выбор одного клиента не меняет экран
//! другим. Файл `pda_charts_presets.json`:
//! ```json
//! {
//!   "named": { "Цех 1 — линия": { "windows": [[12]], "active": 0, "saved_at": "..." } }
//! }
//! ```
//! Ключ `last` (старое автосохранилище состава) больше не пишется и
//! игнорируется при чтении — файлы прошлых версий совместимы.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use std::sync::atomic::Ordering;

/// Имя файла наборов (рядом с db_config.json).
pub const PRESET_FILE: &str = "pda_charts_presets.json";
/// Устаревший ключ автосохранения состава. Больше не пишется; удаляется из
/// файлов старых версий при первой записи набора.
const LAST_KEY: &str = "last";

/// Разумные пределы: состав приходит из UI, но файл правится и руками.
const MAX_WINDOWS: usize = 32;
const MAX_TAGS_TOTAL: usize = 1024;
const MAX_NAME_LEN: usize = 64;

/// Единственная заметка на графике
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct ChartNote {
    /// Уникальный ID заметки
    pub id: String,
    /// Текст заметки
    pub text: String,
    /// X-координата (время/ось времени в единицах графика)
    pub x: f64,
    /// Y-координата (величина/ось значения в единицах графика)
    pub y: f64,
    /// Индекс окна графика, к которому привязана заметка (окна нумеруются с 0
    /// в порядке набора). Старые заметки без поля читаются как окно 0.
    #[serde(default)]
    pub win: usize,
    /// Время создания (ISO строка)
    pub created: String,
}

/// Заметка -> JSON для хранения в наборе.
fn note_json(note: &ChartNote) -> Value {
    json!({
        "id": note.id,
        "text": note.text,
        "x": note.x,
        "y": note.y,
        "win": note.win,
        "created": note.created,
    })
}

/// Заметка из объекта файла. Отсутствующий `win` (старые заметки) -> 0.
fn note_from_obj(obj: &serde_json::Map<String, Value>) -> ChartNote {
    ChartNote {
        id: obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        text: obj.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        x: obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
        y: obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
        win: obj.get("win").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
        created: obj.get("created").and_then(|v| v.as_str()).unwrap_or("").to_string(),
    }
}

/// Получить заметки набора (читает файл). Нет набора/заметок — пустой список.
pub fn get_notes(path: &Path, set_name: &str) -> Vec<ChartNote> {
    let _g = STORE_LOCK.lock().ok();
    let data = load(path);
    data.get("named")
        .and_then(|n| n.get(set_name))
        .and_then(|s| s.get("notes"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|n| n.as_object())
                .map(note_from_obj)
                .collect()
        })
        .unwrap_or_default()
}

/// Добавить заметку в набор
pub fn add_note(path: &Path, set_name: &str, note: &ChartNote) -> Result<(), String> {
    let _g = STORE_LOCK.lock().ok();
    let mut store = load(path);
    // Пустое хранилище (первая заметка в первой версии файла) не должно ронять
    // запись: создаём объект "named", если его ещё нет.
    if !store.get("named").map(Value::is_object).unwrap_or(false) {
        store["named"] = json!({});
    }
    let named = store
        .get_mut("named")
        .and_then(Value::as_object_mut)
        .ok_or("нет named")?;

    let entry = named.entry(set_name.to_string()).or_insert_with(|| {
        json!({"windows": [], "active": 0, "notes": []})
    });

    // Набор без поля notes (создан до появления заметок) — заводим массив.
    if !entry.get("notes").map(Value::is_array).unwrap_or(false) {
        entry["notes"] = json!([]);
    }
    let notes = entry.get_mut("notes").and_then(Value::as_array_mut).ok_or("нет notes array")?;
    notes.push(note_json(note));

    save(path, &store)?;
    Ok(())
}

/// Удалить заметку по ID
pub fn remove_note(path: &Path, set_name: &str, note_id: &str) -> Result<usize, String> {
    let _g = STORE_LOCK.lock().ok();
    let mut store = load(path);
    let named = store
        .get_mut("named")
        .and_then(Value::as_object_mut)
        .ok_or("нет named")?;

    if let Some(entry) = named.get_mut(set_name) {
        if let Some(notes) = entry.get_mut("notes").and_then(Value::as_array_mut) {
            let initial_len = notes.len();
            notes.retain(|n| {
                n.get("id").and_then(|v| v.as_str()) != Some(note_id)
            });
            let removed = initial_len - notes.len();
            if removed > 0 {
                save(path, &store)?;
            }
            return Ok(removed);
        }
    }
    Ok(0)
}

/// Установить/обновить заметки для набора (полная замена)
pub fn set_notes(path: &Path, set_name: &str, notes: &[ChartNote]) -> Result<(), String> {
    let _g = STORE_LOCK.lock().ok();
    let mut store = load(path);
    let named = store
        .get_mut("named")
        .and_then(Value::as_object_mut)
        .ok_or("нет named")?;

    let mut notes_array = Vec::with_capacity(notes.len());
    for note in notes {
        notes_array.push(note_json(note));
    }

    if let Some(entry) = named.get_mut(set_name) {
        entry["notes"] = Value::Array(notes_array);
    } else {
        named.insert(set_name.to_string(), json!({"notes": Value::Array(notes_array)}));
    }

    save(path, &store)?;
    Ok(())
}

/// Последовательный счётчик для уникальности id заметок. Сам по себе он
/// обнуляется при рестарте процесса, поэтому к нему добавляем наносекунды
/// метки создания: коллизии между заметками разных запусков исключены.
static NOTE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Уникальный id заметки: наносекунды текущего момента + локальный счётчик.
fn new_note_id() -> String {
    let seq = NOTE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = chrono::Local::now()
        .timestamp_nanos_opt()
        .unwrap_or_else(|| chrono::Local::now().timestamp_millis() * 1_000_000);
    format!("note_{nanos:x}_{seq:x}")
}

/// Добавить заметку (удобная обертка): генерирует id/created и пишет в набор.
/// `win` — индекс окна графика, к которому относится заметка.
pub fn insert_note(path: &Path, set_name: &str, text: &str, x: f64, y: f64, win: usize) -> Result<ChartNote, String> {
    let note = ChartNote {
        id: new_note_id(),
        text: text.to_string(),
        x,
        y,
        win,
        created: chrono::Local::now().to_rfc3339(),
    };
    add_note(path, set_name, &note)?;
    Ok(note)
}

/// Обновить текст заметки по id. false — заметки с таким id нет.
pub fn update_note(path: &Path, set_name: &str, note_id: &str, text: &str) -> Result<bool, String> {
    let _g = STORE_LOCK.lock().ok();
    let mut store = load(path);
    let named = store
        .get_mut("named")
        .and_then(Value::as_object_mut)
        .ok_or("нет named")?;
    let notes = named
        .get_mut(set_name)
        .and_then(|e| e.get_mut("notes"))
        .and_then(Value::as_array_mut)
        .ok_or("нет notes array")?;
    let mut updated = false;
    for n in notes.iter_mut() {
        if n.get("id").and_then(Value::as_str) == Some(note_id) {
            n["text"] = Value::String(text.to_string());
            updated = true;
            break;
        }
    }
    if updated {
        save(path, &store)?;
    }
    Ok(updated)
}

/// Запись/чтение идут read-modify-write, поэтому их надо сериализовать:
/// два параллельных POST не должны потерять набор друг друга.
static STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Каталог наборов — тот же, где `db_config.json` и `pda_paused.json`.
pub fn presets_path(db_config_path: &Path) -> PathBuf {
    db_config_path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .join(PRESET_FILE)
}

/// Чтение файла. Нет файла или битый JSON — пустой набор (не ошибка: первый
/// запуск и ручная правка конфига не должны ломать вкладку).
fn load(path: &Path) -> Value {
    match std::fs::read_to_string(path) {
        Ok(txt) => match serde_json::from_str::<Value>(&txt) {
            Ok(v) if v.is_object() => v,
            _ => {
                tracing::warn!("{}: не разобран, начинаем с пустых наборов", path.display());
                json!({})
            }
        },
        Err(_) => json!({}),
    }
}

fn save(path: &Path, data: &Value) -> Result<(), String> {
    let txt = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
    std::fs::write(path, txt).map_err(|e| format!("{}: {e}", path.display()))
}

/// Приводит состав из запроса к каноническому виду или возвращает ошибку.
/// Оставляются только положительные целые id тегов; пустые окна сохраняются
/// (окно без сигналов — тоже состояние вкладки).
/// Окно может быть задано двумя способами:
///   * старый формат — просто массив id:  [5, 7]
///   * новый формат — объект с сигналами и высотой: { "signals": [5, 7], "height": 420 }
pub fn sanitize(data: &Value) -> Result<Value, String> {
    let windows = data
        .get("windows")
        .and_then(Value::as_array)
        .ok_or("нет массива windows")?;
    if windows.len() > MAX_WINDOWS {
        return Err(format!("слишком много окон ({} > {MAX_WINDOWS})", windows.len()));
    }
    let mut total = 0usize;
    let mut clean: Vec<Value> = Vec::with_capacity(windows.len());
    for w in windows {
        let (row, height) = match w {
            Value::Array(ids) => {
                let mut row: Vec<i64> = Vec::with_capacity(ids.len());
                for id in ids {
                    let id = id.as_i64().ok_or("id сигнала должен быть числом")?;
                    if id <= 0 {
                        continue;
                    }
                    total += 1;
                    if total > MAX_TAGS_TOTAL {
                        return Err(format!("слишком много сигналов (> {MAX_TAGS_TOTAL})"));
                    }
                    if !row.contains(&id) {
                        row.push(id);
                    }
                }
                (row, None)
            }
            Value::Object(obj) => {
                let signals = obj
                    .get("signals")
                    .and_then(Value::as_array)
                    .ok_or("окно набора должно содержать массив signals")?;
                let mut row: Vec<i64> = Vec::with_capacity(signals.len());
                for id in signals {
                    let id = id.as_i64().ok_or("id сигнала должен быть числом")?;
                    if id <= 0 {
                        continue;
                    }
                    total += 1;
                    if total > MAX_TAGS_TOTAL {
                        return Err(format!("слишком много сигналов (> {MAX_TAGS_TOTAL})"));
                    }
                    if !row.contains(&id) {
                        row.push(id);
                    }
                }
                let height = obj.get("height").and_then(Value::as_u64).map(|h| h as i64);
                (row, height)
            }
            _ => return Err("окно набора должно быть списком id или объектом {signals, height}".into()),
        };
        let mut entry = json!({ "signals": Value::Array(row.into_iter().map(Value::from).collect()) });
        if let Some(h) = height {
            entry["height"] = Value::from(h);
        }
        clean.push(entry);
    }
    let active = data
        .get("active")
        .and_then(Value::as_u64)
        .map(|a| (a as usize).min(clean.len().saturating_sub(1)))
        .unwrap_or(0);
    Ok(json!({
        "windows": clean,
        "active": active,
        "saved_at": chrono::Local::now().to_rfc3339(),
    }))
}

/// Имя набора: без управляющих символов и ограниченной длины. Пустое — ошибка
/// (пустое имя зарезервировано за автозаписью `last`).
fn clean_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("пустое имя набора".into());
    }
    if name.chars().count() > MAX_NAME_LEN {
        return Err(format!("имя набора длиннее {MAX_NAME_LEN} символов"));
    }
    if name.chars().any(|c| c.is_control()) {
        return Err("имя набора содержит управляющие символы".into());
    }
    Ok(name.to_string())
}

/// Список для кнопки «📂 Загрузить набор»: только именованные наборы.
pub fn list(path: &Path) -> Value {
    let _g = STORE_LOCK.lock().ok();
    let store = load(path);
    let named = store.get("named").and_then(Value::as_object);
    let mut sets: Vec<Value> = named
        .map(|m| {
            m.iter()
                .map(|(name, v)| {
                    let windows = v.get("windows").and_then(Value::as_array);
                    let signals: usize = windows
                        .map(|ws| {
                            ws.iter()
                                .filter_map(|w| {
                                    if let Value::Array(arr) = w {
                                        // старый формат: окно — массив id
                                        Some(arr.len())
                                    } else if let Value::Object(obj) = w {
                                        // новый формат: окно — {signals, height}
                                        obj.get("signals")
                                            .and_then(Value::as_array)
                                            .map(|arr| arr.len())
                                    } else {
                                        None
                                    }
                                })
                                .sum()
                        })
                        .unwrap_or(0);
                    json!({
                        "name": name,
                        "windows": v.get("windows").cloned().unwrap_or(json!([])),
                        "active": v.get("active").cloned().unwrap_or(json!(0)),
                        "saved_at": v.get("saved_at").cloned().unwrap_or(Value::Null),
                        "signals": signals,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    // Порядок стабильный по имени — список не «прыгает» между открытиями.
    sets.sort_by(|a, b| {
        a["name"].as_str().unwrap_or("").cmp(b["name"].as_str().unwrap_or(""))
    });
    json!({ "sets": sets })
}

/// Сохранить именованный набор (перезапись по имени — ожидаемое поведение
/// кнопки «Сохранить»). Пустого имени больше нет: это было автосоздание
/// общего «last» состава, из-за которого клиенты перезаписывали экран друг
/// друга.
pub fn put(path: &Path, name: &str, data: &Value) -> Result<Value, String> {
    let clean = sanitize(data)?;
    let name = clean_name(name)?;
    let _g = STORE_LOCK.lock().ok();
    let mut store = load(path);
    // Заметки живут в записи набора, но sanitize() их не знает (он про
    // сигналы). Перезапись «💾 Сохранить набор» не должна их теряет:
    // переносим существующие notes в новое состояние.
    let existing_notes = store
        .get("named")
        .and_then(|n| n.get(&name))
        .and_then(|s| s.get("notes"))
        .cloned();
    let mut entry = clean.clone();
    entry["notes"] = existing_notes.unwrap_or_else(|| json!([]));
    store["named"][&name] = entry;
    // Старое автосохранилище вычищаем при первой записи — оно больше не нужно.
    if let Some(obj) = store.as_object_mut() {
        obj.remove(LAST_KEY);
    }
    save(path, &store)?;
    Ok(json!({
        "ok": true,
        "name": name,
        "saved_at": clean["saved_at"],
    }))
}

/// Удалить именованный набор. false — набора не было.
pub fn remove(path: &Path, name: &str) -> Result<bool, String> {
    let name = clean_name(name)?;
    let _g = STORE_LOCK.lock().ok();
    let mut store = load(path);
    let removed = store
        .get_mut("named")
        .and_then(Value::as_object_mut)
        .and_then(|m| m.remove(&name))
        .is_some();
    if removed {
        save(path, &store)?;
    }
    Ok(removed)
}

// -------------------------------------------------------------------- tests
#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_file(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pda_presets_{}_{}", tag, std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        dir.join(PRESET_FILE)
    }

    #[test]
    fn sanitize_keeps_positive_unique_ids() {
        let v = sanitize(&json!({"windows": [[5, 5, 0, -3, 7], []], "active": 9})).unwrap();
        assert_eq!(v["windows"], json!([{"signals": [5, 7]}, {"signals": []}]), "нули/дубли вне набора, пустое окно живо");
        assert_eq!(v["active"], 1, "активное окно не за пределами списка");
        assert!(sanitize(&json!({"windows": "нет"})).is_err());
    }

    #[test]
    fn only_named_sets_are_stored() {
        let path = tmp_file("mix");
        let _ = std::fs::remove_file(&path);
        assert!(list(&path)["sets"].as_array().unwrap().is_empty(), "первый запуск пуст");
        assert!(list(&path).get("last").is_none(), "автосостава больше нет в ответе");

        // Пустое имя (бывшее автосохранение last) теперь запрещено.
        assert!(put(&path, "", &json!({"windows": [[1]], "active": 0})).is_err());

        put(&path, "Цех 1", &json!({"windows": [[2, 3]], "active": 0})).unwrap();
        put(&path, "Цех 2", &json!({"windows": [[4]], "active": 0})).unwrap();

        let l = list(&path);
        let names: Vec<&str> = l["sets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["Цех 1", "Цех 2"]);
        assert_eq!(l["sets"][0]["signals"], 2, "в списке видно размер набора");

        // Перезапись по имени не создаёт дубль.
        put(&path, "Цех 1", &json!({"windows": [[9]], "active": 0})).unwrap();
        assert_eq!(list(&path)["sets"].as_array().unwrap().len(), 2);
        assert_eq!(list(&path)["sets"][0]["windows"], json!([{"signals": [9]}]));

        assert!(remove(&path, "Цех 1").unwrap());
        assert!(!remove(&path, "Цех 1").unwrap(), "повторное удаление — просто false");
        assert_eq!(list(&path)["sets"].as_array().unwrap().len(), 1);

        // Файл от старой версии с ключом last: при записи он вычищается,
        // а именованные наборы прочитались бы и до записи.
        std::fs::write(
            &path,
            r#"{"last":{"windows":[[7]]},"named":{"Старый":{"windows":[[8]],"active":0}}}"#,
        )
        .unwrap();
        assert_eq!(list(&path)["sets"].as_array().unwrap().len(), 1, "старый last не мешает");
        put(&path, "Новый", &json!({"windows": [[1]], "active": 0})).unwrap();
        let raw: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(raw.get("last").is_none(), "устаревший last удалён из файла");
        assert_eq!(raw["named"].as_object().unwrap().len(), 2);

        // Пустое имя зарезервировано, управляющие символы — ошибка.
        assert!(clean_name("   ").is_err());
        assert!(clean_name("a\u{1}b").is_err());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn notes_round_trip_and_survive_preset_put() {
        let path = tmp_file("notes");
        let _ = std::fs::remove_file(&path);
        assert!(get_notes(&path, "Набор").is_empty(), "набора нет — заметок нет");

        let n1 = insert_note(&path, "Набор", "первая", 100.0, 10.0, 0).unwrap();
        let n2 = insert_note(&path, "Набор", "вторая", 200.0, 20.0, 1).unwrap();
        assert_ne!(n1.id, n2.id, "id заметок уникальны (регрессия: был всегда note_0)");
        assert_eq!(get_notes(&path, "Набор").len(), 2);
        let loaded = get_notes(&path, "Набор");
        assert_eq!(loaded.iter().find(|n| n.id == n2.id).unwrap().win, 1, "win сохранён");

        // «💾 Сохранить набор» (put) не должен затираеть заметки.
        put(&path, "Набор", &json!({"windows": [[1, 2]], "active": 0})).unwrap();
        assert_eq!(get_notes(&path, "Набор").len(), 2, "put сохранил notes");

        // Обновление текста по id; чужого id — false.
        assert!(update_note(&path, "Набор", &n1.id, "изменена").unwrap());
        let notes = get_notes(&path, "Набор");
        assert!(notes.iter().any(|n| n.id == n1.id && n.text == "изменена"));
        assert!(!update_note(&path, "Набор", "нет_такого", "x").unwrap());

        // Удаление по id убирает ровно одну заметку.
        assert_eq!(remove_note(&path, "Набор", &n2.id).unwrap(), 1);
        let notes = get_notes(&path, "Набор");
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].id, n1.id);

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
