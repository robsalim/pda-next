//! AppCore — единое состояние приложения (ядро).
//!
//! Axum забирает Arc<AppCore> в State; Tauri-оболочка (pda-desktop) позже
//! клонирует тот же Arc в tauri::State. Внутри:
//!   db        — сервис БД (он же DbConfigStore и DbWriter),
//!   registry  — живые значения тегов (читается без блокировок менеджера),
//!   manager   — драйверы + журнал (mut-операции только под write-локом),
//!   live_tx   — broadcast-издатель снимков для WebSocket.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use pda_core::core::tag_registry::TagRegistry;
use pda_core::database::db_service::{DatabaseService, DbConfig};
use pda_core::drivers::driver_manager::{DriverManager, WatchdogConfig};
use tokio::sync::{broadcast, RwLock};

/// Период рассылки live-снимков в WebSocket (мс).
const LIVE_PUSH_MS: u64 = 500;

pub struct AppCore {
    /// Текущий сервис БД. ArcSwap-подобная замена через RwLock: переподключение
    /// меняет его целиком (Python: self.db = DatabaseService(**cfg)).
    pub db: RwLock<Arc<DatabaseService>>,
    pub registry: Arc<TagRegistry>,
    pub manager: RwLock<DriverManager>,
    pub live_tx: broadcast::Sender<String>,
    /// Режим «только просмотр»: опрос модулей остановлен. Нужен, чтобы рядом
    /// с рабочей копией можно было запустить вторую — она покажет историю и
    /// графики, но не будет опрашивать ПЛК и занимать порт Modbus-сервера.
    pub view_only: AtomicBool,
    /// Куда писать db_config.json при переключении БД (тот же каталог, откуда
    /// читали — аналог поведения Python-приложения на месте запуска).
    pub db_config_path: PathBuf,
    /// Куда сохранять экспортированные PNG (/api/export/png). По умолчанию
    /// «Загрузки» пользователя; тесты подменяют на временный каталог.
    pub exports_dir: PathBuf,
}

impl AppCore {
    /// Собирает ядро поверх уже открытой базы (путь конфига — по умолчанию).
    pub fn new(db: Arc<DatabaseService>) -> Arc<Self> {
        Self::with_config_path(db, PathBuf::from("db_config.json"))
    }

    pub fn with_config_path(db: Arc<DatabaseService>, db_config_path: PathBuf) -> Arc<Self> {
        Self::with_config_and_exports(db, db_config_path, crate::exports_dir())
    }

    /// То же, но с явным каталогом экспорта PNG (тесты пишут во временный).
    pub fn with_config_and_exports(
        db: Arc<DatabaseService>,
        db_config_path: PathBuf,
        exports_dir: PathBuf,
    ) -> Arc<Self> {
        let mut manager = DriverManager::new(db.clone(), db.clone(), None);
        // Ручные паузы модулей переживают рестарт процесса: sidecar-файл
        // pda_paused.json в том же каталоге, где db_config.json. Загружается
        // сразу — start() ниже не поднимет то, что остановил оператор.
        let pause_file = db_config_path
            .parent()
            .map(|d| d.join("pda_paused.json"))
            .unwrap_or_else(|| PathBuf::from("pda_paused.json"));
        manager.set_pause_file(pause_file);
        let registry = manager.registry.clone();
        let (live_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            db: RwLock::new(db),
            registry,
            manager: RwLock::new(manager),
            live_tx,
            view_only: AtomicBool::new(false),
            db_config_path,
            exports_dir,
        })
    }

    /// Открытие БД из db_config.json и сборка ядра.
    pub async fn from_config(cfg: DbConfig, db_config_path: PathBuf) -> Arc<Self> {
        // Поднимаем приоритет процесса (Windows: ABOVE_NORMAL) — опрос не конкурирует с HTTP/WS.
        pda_core::drivers::priority::set_process_priority();
        let retention = cfg.retention_days;
        let db = Arc::new(DatabaseService::open(cfg).await);
        let core = Self::with_config_path(db, db_config_path);
        // Глубина хранения переживает рестарт: берётся из db_config.json.
        if retention > 0.0 {
            core.manager.read().await.set_retention_days(retention);
        }
        core
    }

    pub async fn db_snapshot(&self) -> Arc<DatabaseService> {
        self.db.read().await.clone()
    }

    /// Запуск ядра: журнал стартует всегда, драйверы — только если это не
    /// режим «только просмотр».
    pub async fn start(&self, view_only: bool) {
        self.view_only.store(view_only, Ordering::SeqCst);
        let mut mgr = self.manager.write().await;
        if view_only {
            mgr.start_journal().await;
        } else {
            mgr.start_all().await;
        }
    }

    /// true — опрос остановлен (только просмотр истории).
    pub fn is_view_only(&self) -> bool {
        self.view_only.load(Ordering::SeqCst)
    }

    /// Включить/выключить режим «только просмотр». При включении опрос
    /// останавливается и порты освобождаются, при выключении — поднимается
    /// заново из текущей конфигурации. Возвращает новое состояние.
    pub async fn set_view_only(&self, on: bool) -> bool {
        self.view_only.store(on, Ordering::SeqCst);
        let mut mgr = self.manager.write().await;
        // Вместе с драйверами поднимаем/останавливаем и журнал: при
        // остановленном опросе реестр замирает, а heartbeat-теги
        // (log_interval_ms > 0) продолжали бы писать каждую секунду одну и ту
        // же точку — счётчик «записано» рос бы при пустом графике, а база
        // наполнялась дублями.
        if on {
            mgr.stop_all().await;
        } else {
            mgr.start_all().await;
        }
        on
    }

    /// Переподключение на новую конфигурацию БД (аналог _reconnect_database):
    /// остановить драйверы, открыть новую базу, заменить её в менеджере,
    /// перезапустить. Возвращает ошибку открытия, если новая база недоступна.
    pub async fn switch_database(&self, cfg: DbConfig) -> Result<(), String> {
        let candidate = DatabaseService::open(cfg).await;
        if let Some(err) = &*candidate.last_error.lock().unwrap() {
            return Err(err.clone());
        }
        let new_db = Arc::new(candidate);
        let view_only = self.is_view_only();

        {
            let mut mgr = self.manager.write().await;
            mgr.stop_all().await;
            mgr.set_store(new_db.clone());
            mgr.set_db(new_db.clone());
            // В «только просмотр» опрос не поднимаем и после смены базы.
            if view_only {
                mgr.start_journal().await;
            } else {
                mgr.start_all().await;
            }
        }
        *self.db.write().await = new_db;
        Ok(())
    }

    /// Фоновая задача-супервизор: раз в `WatchdogConfig::tick_ms` проверяет
    /// модули опроса и перезапускает те, что умерли (задача завершилась) или
    /// долго не обменивались с устройством. Нужен потому, что переподключение
    /// внутри цикла опроса помогает не всегда: Modbus-сервер с занятым портом
    /// вообще не поднимается, а зависший сокет S7有时 держит сессию ПЛК.
    pub fn spawn_watchdog(self: &Arc<Self>) {
        let core = self.clone();
        tokio::spawn(async move {
            let cfg = WatchdogConfig::default();
            let mut ticker =
                tokio::time::interval(std::time::Duration::from_millis(cfg.tick_ms));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                // В «только просмотр» модулей нет (список пуст) — не мешаем.
                if core.is_view_only() {
                    continue;
                }
                let restarted = core.manager.write().await.watchdog_tick(&cfg);
                for m in restarted {
                    tracing::warn!("[Watchdog] Автоперезапуск: {m}");
                }
            }
        });
    }

    /// Фоновая задача: каждые LIVE_PUSH_MS мс отдаёт снимок реестра всем
    /// WebSocket-подписчикам.
    pub fn spawn_live_pump(self: &Arc<Self>) {
        let core = self.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_millis(LIVE_PUSH_MS));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                let snapshot = core.registry.live_snapshot();
                let rows: Vec<serde_json::Value> = snapshot
                    .into_iter()
                    .map(|lv| {
                        serde_json::json!({
                            "id": lv.tag_id,
                            "value": lv.value,
                            "quality": lv.quality,
                            "timestamp": lv.timestamp.map(|t| t.timestamp() as f64),
                        })
                    })
                    .collect();
                let msg = serde_json::json!({ "type": "live", "rows": rows }).to_string();
                // Никто не слушает — не страшно, рассылка для читателей.
                let _ = core.live_tx.send(msg);
            }
        });
    }
}
