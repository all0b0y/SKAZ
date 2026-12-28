"""Frozen synthetic relevance checks. Run with a 0.4.2 backend as argument, optionally --rrf."""

from __future__ import annotations

import argparse
import json
import math
import platform
import sqlite3
import statistics
import sys
import time
from collections import defaultdict
from dataclasses import replace
from pathlib import Path

# Titles are deliberately neutral. Documents are lists of consecutive audio fragments.
DOCS = [
    ["Энтропия"] * 25,
    ["Энтропия идеального газа зависит от объёма."],
    ["Энтропия как мера неопределенности в теории информации."],
    ["Модель и переобучение на малой выборке."],
    ["Модель атома водорода."],
    ["Переобучение сотрудников."],
    ["Ядро операционной системы управляет памятью."],
    ["Ядро атома состоит из протонов и нейтронов."],
    ["Обучение с подкреплением", "Вознаграждение определяет цель агента."],
    ["Поиск ближайших соседей в векторном пространстве."],
    ["Алгоритмы поиска кратчайшего пути в графе."],
    ["В теории графов изучают рёбра и вершины."],
    ["Доклад о сжатии видео и форматах файлов."],
    ["Видеокодек уменьшает размер файла."],
    ["Влияние температуры на скорость химической реакции."],
    ["Устройство нейронной сети и нейронные слои."],
    ["Сетевая карта распределяет пакеты по очередям."],
    ["Основы автоматического распознавания речи."],
    ["Валидация модели проверяет обобщение."],
    ["Код проекта SK-043 и срок сдачи в среду."],
    ["Нейронные сети используют градиентный спуск."],
    ["Разбор метода опорных векторов."],
    ["Анализ отчёта о продажах за апрель."],
    ["Введение в SQL и транзакции SQLite."],
]
GOLD = {
    "энтропия": [0, 1, 2],
    "энтропии": [0, 1, 2],
    "что такое энтропия": [0, 1, 2],
    "модель переобучение": [3],
    "ядро операционной системы": [6],
    "ядро атома": [7],
    "обучение вознаграждение": [8],
    "kNN": [9],
    "энтропя": [0, 1, 2],
    "поиск кратчайшего пути": [10],
    "ребра и вершины": [11],
    "сжатие видео": [12],
    "химическая реакция": [14],
    "нейронные сети": [15, 20],
    "распознавание речи": [17],
    "модели валидация": [18],
    "SK-043": [19],
    "метод опорных векторов": [21],
    "отчет о продажах": [22],
    "SQL транзакции": [23],
    "сетевая карта": [16],
    "чем уменьшить размер ролика": [12, 13],
    "преобразование голоса в текст": [17],
    "поиск соседей": [9],
    "ядро планеты": [],
    "SQL астрономия": [],
    "перенос энергии": [],
    "SK-099": [],
    "продажи в августе": [],
    "теория музыки": [],
}


# A separate subject mix for checking generalization after tuning on GOLD.
CHECK_DOCS = [
    ["Маршрутизация пакетов по сети."] * 24,
    ["Таблица маршрутизации IPv6 содержит адреса сетей."],
    ["Резервное копирование базы данных каждую пятницу."],
    ["Настройка базы данных PostgreSQL и индексов."],
    ["Согласование плана отпуска на июль."],
    ["Расчёт стоимости доставки в Казань."],
    ["Расчёт расхода топлива для грузового транспорта."],
    ["Гравитационные волны обнаружены с помощью интерферометра."],
    ["Звуковые волны распространяются в воздухе."],
    ["Планирование релиза.", "Сроки перенесены на ноябрь."],
    ["Параметры сборки release_candidate для Linux."],
    ["Проверка сертификата HTTPS и подключение к серверу."],
    ["Сравнение облачного и локального хранения данных."],
    ["Импорт таблицы CSV с разделителем."],
    ["Таблица расходов на проживание."],
    ["Микроскопические грибы и бактерии."],
    ["Выращивание грибов в теплице."],
    ["Работа со слоями в графическом редакторе."],
    ["Слои атмосферы и климат."],
    ["Фотосинтез растений зависит от освещения."],
    ["Договор аренды помещения № А-127 подписан."],
    ["Разбор обращения А-172."],
    ["Очереди задач в Python."],
    ["Контроль версий Git и конфликты при слиянии."],
]
CHECK_GOLD = {
    "маршрутизация": [0, 1],
    "база данных": [2, 3],
    "резервное копирование": [2],
    "индексы PostgreSQL": [3],
    "когда отпуск": [4],
    "расчет доставки": [5],
    "расход топлива": [6],
    "гравитационных волн": [7],
    "волны": [7, 8],
    "релиза сроки": [9],
    "release_candidate": [10],
    "настройка HTTPS": [11],
    "облачное хранение": [12],
    "импорт CSV": [13],
    "таблица": [1, 13, 14],
    "грибы": [15, 16],
    "выращивание грибов": [16],
    "графический редактор": [17],
    "слои атмосферы": [18],
    "что такое фотосинтез": [19],
    "А-127": [20],
    "аренда помещения": [20],
    "очередь задач": [22],
    "Git merge": [23],
    "облачные вычисления": [],
    "А-128": [],
    "доставка в Самару": [],
    "сертификат об образовании": [],
    "солнечные батареи": [],
    "аренда транспорта": [],
}


def fusion(*lists: list[int], k: int = 60) -> list[int]:
    scores: dict[int, float] = defaultdict(float)
    for ranking in lists:
        for rank, doc in enumerate(ranking, 1):
            scores[doc] += 1 / (k + rank)
    return sorted(scores, key=lambda d: -scores[d])


def report(results: dict[str, list[int]], gold: dict[str, list[int]]) -> dict[str, float]:
    metrics: dict[str, list[float]] = defaultdict(list)
    for q, docs in results.items():
        expected = gold[q]
        if not expected:
            metrics["false_positive_rate"].append(float(bool(docs)))
            continue
        top = docs[:3]
        correct = len(set(top).intersection(expected))
        p = correct / len(top) if top else 0.0
        r = correct / len(expected)
        metrics["precision_up_to_3"].append(p)
        metrics["recall_at_3"].append(r)
        metrics["f1_up_to_3"].append(2 * p * r / (p + r) if p + r else 0)
        metrics["mrr_at_10"].append(next((1 / i for i, d in enumerate(docs[:10], 1) if d in expected), 0.0))
    return {key: round(statistics.mean(vals), 4) for key, vals in metrics.items()}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("backend", type=Path)
    parser.add_argument("--rrf", action="store_true")
    parser.add_argument("--validation", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    root = args.backend.resolve()
    sys.path[:0] = [str(root / "src"), str(root / "tests/knowledge")]
    from test_index_scale import synthetic_scan

    from skaz.knowledge.index import indexer
    from skaz.knowledge.index.search import search
    from skaz.knowledge.store.database import KnowledgeDatabase

    documents, gold = (CHECK_DOCS, CHECK_GOLD) if args.validation else (DOCS, GOLD)
    scan = synthetic_scan(len(documents), max(map(len, documents)), 0)
    for material, texts in zip(scan.materials, documents, strict=True):
        fs = material.files.fragments
        fs[:] = [replace(f, text=t) for f, t in zip(fs[: len(texts)], texts, strict=True)]
    db = KnowledgeDatabase(":memory:")
    modes: dict[str, dict[str, list[int]]] = {}
    times: dict[str, float] = {}
    try:
        indexer.replace_index(db, scan)
        for mode in ("search", "evidence"):
            samples = []
            ranking = {}
            for run in range(11):
                for q in gold:
                    start = time.perf_counter_ns()
                    hits = search(db, q, limit=20, evidence=mode == "evidence")
                    assert not hits.degraded
                    ranking[q] = list(dict.fromkeys(int(f.material_id[4:]) for f in hits.fragments))
                    if run:
                        samples.append((time.perf_counter_ns() - start) / 1e6)
            modes[mode] = ranking
            times[mode] = round(sorted(samples)[math.ceil(0.95 * len(samples)) - 1], 3)
    finally:
        db.close()
    if args.rrf:
        import numpy as np

        from skaz.knowledge.me.semantic import ENCODER

        # Exact cosine search on the small, fully visible fixture. No vectors leave this process.
        vectors = np.asarray([ENCODER.vector(" ".join(doc)) for doc in documents], dtype=np.float32)
        if vectors.shape != (len(documents), 312):
            raise RuntimeError("The bundled offline RuBERT encoder is unavailable")
        dense = {}
        samples = []
        for q in gold:
            start = time.perf_counter_ns()
            scores = vectors @ np.asarray(ENCODER.vector(q), dtype=np.float32)
            dense[q] = np.argsort(-scores, kind="stable")[:10].tolist()
            samples.append((time.perf_counter_ns() - start) / 1e6)
        times["dense"] = round(sorted(samples)[math.ceil(0.95 * len(samples)) - 1], 3)
        modes["dense"] = dense
        modes["rrf"] = {q: fusion(modes["search"][q][:10], dense[q]) for q in gold}
        modes["rrf_lexical_candidates"] = {
            q: [d for d in modes["rrf"][q] if d in modes["search"][q]] for q in gold
        }
    output = json.dumps(
        {
            "python": platform.python_version(),
            "sqlite": sqlite3.sqlite_version,
            "fixture": "validation" if args.validation else "development",
            "documents": len(documents),
            "queries": len(gold),
            "metrics": {m: report(r, gold) for m, r in modes.items()},
            "warm_p95_ms": times,
            "top3": {q: {m: r[q][:3] for m, r in modes.items()} for q in gold},
        },
        ensure_ascii=False,
        indent=2,
    )
    if args.output:
        args.output.write_text(output + "\n", encoding="utf-8")
    else:
        print(output)


if __name__ == "__main__":
    main()
