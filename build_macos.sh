#!/usr/bin/env bash
set -euo pipefail

# Скрипт для macOS: собирает PDA Next-Gen через cargo.
# Если запущен из папки с репозиторием (.git есть) — просто обновляет и собирает.
# Если запущен из пустой папки — клонирует репозиторий сюда.
# Если запущен из любой другой папки — создаёт подпапку pda-next.

REPO_URL="https://github.com/robsalim/pda-next.git"

echo "==> Проверка инструментов..."
command -v git >/dev/null 2>&1 || { echo "Ошибка: git не установлен"; exit 1; }
command -v cargo >/dev/null 2>&1 || { echo "Ошибка: cargo не найден. Установите Rust: https://rustup.rs/"; exit 1; }

echo "==> Проверка репозитория..."
if [ -d ".git" ]; then
    echo "Репозиторий уже здесь — обновляю..."
    git pull origin main
elif [ -z "$(ls -A . 2>/dev/null)" ]; then
    echo "Папка пуста — клонирую репозиторий сюда..."
    git clone --depth 1 "$REPO_URL" .
else
    echo "Текущая папка не пуста и не является репозиторием."
    echo "Клонирую в подпапку ./pda-next ..."
    git clone --depth 1 "$REPO_URL" pda-next
    cd pda-next
fi

echo "==> Сборка через cargo (release)..."
cargo build --release

echo "==> Готово. Готовые бинарники:"
ls -1 target/release/ | grep -E '^(pda-server|pda-desktop)$' || true
echo "Полный список в папке target/release/"
