#!/usr/bin/env bash
set -euo pipefail

# ============================================================
#  Обновление исходников pda-next и пересборка pda-server
#  Debian / Ubuntu, запуск ОТ ROOT, из ЛЮБОЙ директории
#
#  Env-опции:
#   BRANCH=main              ветка
#   SRC_DIR=/root/pda-next-src   куда распаковывать (по умолчанию)
#   SERVICE=pda-server       юнит systemd
#   CARGO_PKG=pda-server     имя пакета
#   CLEAN_BEFORE=0           1 = удалить всё кроме target/ перед распаковкой
#   RESTART_ON_FAIL=1        1 = вернуть старую версию сервиса при ошибке
#   LOCKED=0                 1 = cargo build --locked
# ============================================================

REPO="robsalim/pda-next"
BRANCH="${BRANCH:-main}"
SRC_DIR="${SRC_DIR:-/root/pda-next-src}"
SERVICE="${SERVICE:-pda-server}"
CARGO_PKG="${CARGO_PKG:-pda-server}"
CLEAN_BEFORE="${CLEAN_BEFORE:-0}"
RESTART_ON_FAIL="${RESTART_ON_FAIL:-1}"
LOCKED="${LOCKED:-0}"

log()  { printf '\033[1;34m[%s]\033[0m %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '\033[1;33m[%s] WARN:\033[0m %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die()  { printf '\033[1;31m[%s] FATAL:\033[0m %s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }

# ---------- root ---------- 
[ "$(id -u)" -eq 0 ] || die "Запускать от root (вы: $(id -un))"

# ---------- жёсткий путь, не зависим от CWD ---------- 
case "$SRC_DIR" in
    /|/root|/home|/usr|/etc|/var|/bin|/sbin|/lib|/lib64|/opt|/srv|/boot|/proc|/sys|/dev|"")
        die "SRC_DIR='$SRC_DIR' — опасный путь. Оставьте дефолт /root/pda-next-src или задайте явно"
        ;;
esac
mkdir -p "$SRC_DIR"
cd "$SRC_DIR"
SRC_DIR="$(pwd -P)"
log "REPO=${REPO}  BRANCH=${BRANCH}  SRC_DIR=${SRC_DIR}  CWD=$(pwd)"

# ---------- trap: вернуть сервис при падении ---------- 
SERVICE_STOPPED=0
on_exit() {
    local rc=$?
    trap - EXIT INT TERM
    if [ "$rc" -ne 0 ] && [ "$SERVICE_STOPPED" -eq 1 ] && [ "$RESTART_ON_FAIL" = "1" ]; then
        warn "Скрипт упал (код $rc). Возвращаю ${SERVICE} на старой версии..."
        systemctl start "$SERVICE" \
            || warn "Не удалось поднять ${SERVICE}. Смотрите: journalctl -u ${SERVICE} -n 100 --no-pager"
    fi
    exit "$rc"
}
trap on_exit EXIT INT TERM

# ---------- зависимости ---------- 
need_pkgs=()
for c in git curl tar make gcc g++ pkg-config; do
    command -v "$c" >/dev/null 2>&1 || need_pkgs+=(build-essential)
done
[ -f /usr/include/openssl/ssl.h ] || need_pkgs+=("libssl-dev")

if [ "${#need_pkgs[@]}" -gt 0 ]; then
    mapfile -t need_pkgs < <(printf '%s\n' "${need_pkgs[@]}" | sort -u)
    log "Устанавливаю пакеты: ${need_pkgs[*]}"
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need_pkgs[@]}"
fi

# ---------- cargo ---------- 
if ! command -v cargo >/dev/null 2>&1; then
    log "cargo не найден — ставлю rustup для root (stable, minimal)"
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
        | sh -s -- -y --profile minimal --default-toolchain stable
fi
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || die "cargo всё ещё не в PATH"

# ---------- проверка юнита ---------- 
systemctl cat "$SERVICE" >/dev/null 2>&1 \
    || warn "юнит ${SERVICE}.service не найден в systemd — проверьте имя (SERVICE=pda-server)"

# ---------- 1. скачать и распаковать поверх ---------- 
if [ "$CLEAN_BEFORE" = "1" ]; then
    warn "CLEAN_BEFORE=1: удаляю всё в $SRC_DIR, кроме target/"
    find "$SRC_DIR" -mindepth 1 -maxdepth 1 ! -name target -exec rm -rf {} +
fi

URL="https://codeload.github.com/${REPO}/tar.gz/refs/heads/${BRANCH}"
TARBALL="$(mktemp --suffix=.tar.gz -p /tmp)"
trap 'rm -f "$TARBALL"' EXIT
log "Скачиваю $URL"
curl -fsSL "$URL" -o "$TARBALL" || die "Не скачался tarball: $URL"
log "Распаковываю поверх $SRC_DIR (совпавшие файлы перезаписываются)"
tar -xzf "$TARBALL" -C "$SRC_DIR" --strip-components=1 --overwrite

[ -f "$SRC_DIR/Cargo.toml" ] || die "В $SRC_DIR нет Cargo.toml — что-то не так с архивом"

# tar не сохраняет executable-бит — восстановим для всех шелл-скриптов,
# иначе крон не сможет запустить update-pda.sh (и другие .sh) после обновления
chmod +x "$SRC_DIR"/*.sh 2>/dev/null || true

# ---------- 2. остановить ---------- 
log "systemctl stop $SERVICE"
systemctl stop "$SERVICE"
SERVICE_STOPPED=1

# ---------- 3. сборка ---------- 
BUILD_ARGS=(--release -p "$CARGO_PKG")
[ "$LOCKED" = "1" ] && BUILD_ARGS+=(--locked)
log "cargo build ${BUILD_ARGS[*]}  (в $SRC_DIR)"
if ! cargo build "${BUILD_ARGS[@]}"; then
    die "Сборка провалилась (trap вернёт старую версию сервиса)"
fi

# ---------- 4. запуск ---------- 
RESTART_ON_FAIL=0
log "systemctl start $SERVICE"
systemctl start "$SERVICE" || die "Не удалось запустить ${SERVICE}. Смотрите: journalctl -u ${SERVICE} -n 100 --no-pager"
SERVICE_STOPPED=0

log "Готово ✔"
systemctl --no-pager --lines=15 status "$SERVICE" || true