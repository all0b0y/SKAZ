"""Поправка к A1: фильтр секретов оставляет обычный учебный текст, проверка адреса — обычные параметры."""
from __future__ import annotations

import pytest

from skaz.knowledge.chats.history import redacted
from skaz.knowledge.extensions.credentials import query_credentials


@pytest.mark.parametrize("line", [
    "Токен — это минимальная единица текста для модели.",
    "Token: a chunk of text the model reads.",
    "Числа Фибоначчи: 1 1 2 3 5 8 13 21 34 55 89",
    "ISBN 978-3-16-148410-0",
    "Статья doi.org/10.1145/3442188.3445922 и arXiv 2401.12345",
    "Password: a string used to prove who you are",
    "PIN: Personal Identification Number",
    "Authorization: how OAuth works",
    "Bearer capacity is 40 kPa",
    "UUID 550e8400-e29b-41d4-a716-446655440000",
    "secret = общий секрет двух сторон в протоколе Диффи — Хеллмана",
    "Access token — короткий, refresh token — длинный",
    "Токен: слово, слог или знак препинания",
    "Пароль: длинный, без имени и даты рождения",
])
def test_ordinary_text_is_kept_whole(line: str) -> None:
    assert (
        redacted(f"Первая строка.\n{line}\nПоследняя строка.") == f"Первая строка.\n{line}\nПоследняя строка."
    )


@pytest.mark.parametrize(
    "line",
    [
        "Пароль: солнце",
        "мой пароль qwerty123",
        "пароль от роутера: Kot-2024",
        "Пароль — Весна2026!",
        "password is hunter2",
        "Карта 4111 1111 1111 1111",
        "4111111111111111 до 12/28",
        "карта 5500-0000-0000-0004",
        "American Express 3782 822463 10005",
        "PIN 4821",
        "пин-код: 0912",
        "код из смс 482913",
        "токен доступа AbCdEf123456",
        "secret = f7Qk29xLmZ",
        "api_key=sk-abcdefghijkl1234",
        "Authorization: Bearer abcdefgh12345678",
        "Authorization: Basic dXNlcjpwYXNz",
        "seed phrase: apple river stone cloud lamp",
        "Пароль: Kot2024, логин admin",
        "password: hunter2, user: lena",
    ],
)
def test_a_secret_is_still_replaced(line: str) -> None:
    assert redacted(f"Первая строка.\n{line}\nПоследняя строка.") == "Первая строка.\n…\nПоследняя строка."


@pytest.mark.parametrize(
    "query", ["signature_style=long", "auth_mode=oauth", "token_limit=100", "key_id=5", "secretKeyName=main"]
)
def test_a_setting_about_a_key_is_not_a_key(query: str) -> None:
    assert not query_credentials("https://notes.test/mcp?" + query)


@pytest.mark.parametrize(
    "query",
    [
        "token_value=abcd1234efgh5678",
        "auth_mode=sk-abcdefghijkl1234",
        "api_key=abc",
        "x-api-key=abcd",
        "clientSecret=abcd",
        "key=abcd",
    ],
)
def test_a_key_in_the_address_is_still_found(query: str) -> None:
    assert query_credentials("https://notes.test/mcp?" + query)
