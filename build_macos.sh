#!/usr/bin/env bash
set -euo pipefail

# Скрипт для macOS: скачивает исходники PDA Next-Gen с GitHub и собирает через cargo.
# Перед запуском убедитесь, что установлены Xcode Command Line Tools (xcode-select --install)
# и Rust (https://rustup.rs/).

REPO_URL="https://github.com/robsalim/pda-next.git"
DIR="pda-next"

echo "==> Проверка инструментов..."
command -v git >/dev/null 2>&1 || { echo "Ошибка: git не установлен"; exit 1; }
command -v cargo >/dev/null 2>&1 || { echo "Ошибка: cargo не найден. Установите Rust: https://rustup.rs/"; exit 1; }

echo "==> Клонирование репозитория..."
if [ -d "$DIR" ]; then
  echo "Папка '$DIR' уже существует — обновляю..."
  cd "$DIR"
  git pull origin main
else
  git clone --depth 1 "$REPO_URL" "$DIR"
  cd "$DIR"
fi

echo "==> Сборка через cargo (release)..."
cargo build --release

echo "==> Готово. Готовые бинарники:"
ls -1 target/release/ | grep -E '^(pda-server|pda-desktop)$' || true
echo "Полный список в папке target/release/"
